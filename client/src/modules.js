// One source of truth for per-user module access.
// users.modules is NULL (= every module the role allows, the original
// behaviour) or an array of these keys. Admins always see everything —
// module restriction is for handing a focused slice of the ERP to a user.
export const MODULES = [
  { key: 'dashboard', label: 'Dashboard', path: '/' },
  { key: 'track', label: 'Tracking', path: '/track' },
  { key: 'status_sheet', label: 'Status Sheet', path: '/status-sheet' },
  { key: 'orders', label: 'Sales Orders', path: '/orders' },
  // Costing — new-product costing and quotation prices. Tick-only (TICK_ONLY_MODULES).
  { key: 'costing', label: 'Costing', path: '/costing' },
  { key: 'dispatch_invoice', label: 'Dispatch & Invoice', path: '/dispatch-invoice' },
  { key: 'accounts', label: 'Accounts', path: '/accounts' },
  { key: 'planning', label: 'Planning', path: '/planning' },
  { key: 'artwork', label: 'Artwork', path: '/artwork' },
  // AVS — printed-carton verification reports and QA's release decision.
  { key: 'avs', label: 'Artwork Verification (AVS)', path: '/avs' },
  { key: 'production', label: 'Job Cards', path: '/production' },
  { key: 'print_planning', label: 'Print Planning', path: '/print-planning' },
  { key: 'floor', label: 'Live Floor', path: '/floor' },
  { key: 'extra_sheets', label: 'Extra Sheets', path: '/extra-sheets' },
  { key: 'cutting_variances', label: 'Cutting Variances', path: '/cutting-variances' },
  { key: 'stage_discrepancies', label: 'Sort & Paste Discrepancies', path: '/stage-discrepancies' },
  { key: 'stock_writeons', label: 'Stock Write-Ons', path: '/stock-writeons' },
  { key: 'logbook', label: 'Logbook', path: '/logbook' },
  { key: 'procurement', label: 'Procurement', path: '/procurement' },
  { key: 'inventory', label: 'Warehouse', path: '/inventory' },
  { key: 'reports', label: 'Reports', path: '/reports' },
  { key: 'masters', label: 'Masters', path: '/masters' },
  { key: 'tooling', label: 'Tooling Hub', path: '/tooling' },
  // COA Register — the Certificates of Analysis as filed in Drive, mirrored in.
  // Downloading a COA needs users.coa_download as well (server coa-register.js).
  { key: 'coa_register', label: 'COA Register', path: '/coa-register' },
  { key: 'shade_cards', label: 'Shade Cards', path: '/tooling/shade-cards', aliases: ['/shade-cards'] },
  // Finance — the books of account. Before Fluence, which has to stay last (kit-studio.test.js).
  // General Accounting — a clone of Finance in its own ga_* tables, for the complete books. Just before Finance.
  { key: 'general_accounting', label: 'General Accounting', path: '/general-accounting' },
  { key: 'finance', label: 'Finance', path: '/finance' },
  // Fluence — kits, their prescriptions and Kit Studio, for Fluence
  // Pharmaceuticals only. Last, so no login's first-allowed module changes
  // because it exists. Kit Studio was a module of its own until the two became
  // one: its page (/kit-studio) and its key still open this one (FLUENCE_KEYS).
  { key: 'fluence', label: 'Fluence (kits, prescriptions & Kit Studio)', path: '/fluence', aliases: ['/kit-studio'] },
];

// The Fluence module's keys: its own, and Kit Studio's from before the merge —
// a login given either opens the one module.
export const FLUENCE_KEYS = ['fluence', 'kit_studio'];

// Modules a login opens only when ticked by name. "No ticks" (users.modules
// NULL) opens every other module, which suits plant screens; Costing holds
// quotation prices and margins, so a login gets it by being given it.
export const TICK_ONLY_MODULES = ['costing'];

// The Fluence module's tabs — the chips along the top of its page, grouped as
// the page shows them. users.fluence_tabs is NULL (= every tab) or an array of
// these keys: Masters → Users ticks which tabs a login may open, like Live Floor's
// stations. The server holds a login to the same ticks (server/src/access.js):
// what only an unticked tab reads or changes is refused. `view` is the Kit Studio
// view a tab shows (the studio runs inside the page).
export const FLUENCE_TABS = [
  { key: 'overview', label: 'Overview', group: 'Kits', view: 'overview', hint: 'Kit Studio at a glance' },
  { key: 'kits', label: 'Kits', group: 'Kits', view: 'kits', hint: 'Each kit’s carton, arrangement, items and prescription' },
  { key: 'build', label: 'New kit', group: 'Kits', view: 'build', hint: 'Design a new kit and add it to Kits' },
  { key: 'drafts', label: 'Drafts', group: 'Kits', view: 'drafts', hint: 'Kits still being designed' },
  { key: 'inner', label: 'Inner products', group: 'Masters', view: 'products', hint: 'Item sizes, codes, dosage form and packaging' },
  { key: 'products', label: 'Fluence products', group: 'Masters', hint: 'The FP cartons, with their kit and prescription' },
  { key: 'customer', label: 'Customer list', group: 'Masters', hint: 'The customer’s kit list and the carton each is printed as' },
  { key: 'changes', label: 'Change log', group: 'Records', hint: 'Every change, who made it, signed' },
  { key: 'mrp', label: 'MRP updates', group: 'Records', hint: 'Every MRP change, old → new, and Colour Impressions’ acknowledgment' },
  { key: 'mail', label: 'From Fluence mail', group: 'Records', staff: true, hint: 'Prescriptions, MRPs and new kits read from Fluence’s mails — saved, held or compared' },
  { key: 'settings', label: 'Export & settings', group: 'Records', view: 'export', hint: 'Spreadsheet exports and the carton clearances' },
];
export const FLUENCE_TAB_KEYS = FLUENCE_TABS.map(t => t.key);
// The tabs a kit is opened from to change what is in it and its prescription
// (the Fluence drawer's Edit): Kits, Fluence products and the Customer list.
export const KIT_EDIT_TABS = ['kits', 'products', 'customer'];

// The Fluence tabs this login may open, in the page's order. Admins, and a
// login with no tab ticks at all (NULL), open every tab — except that a tab
// marked staff (Colour Impressions' own, like From Fluence mail) is never a
// customer's login's, ticked or not.
export function fluenceTabsOf(user) {
  if (!user) return [];
  if (user.role === 'admin') return FLUENCE_TAB_KEYS.slice();
  const keys = isFluenceOnly(user) ? FLUENCE_TABS.filter(t => !t.staff).map(t => t.key) : FLUENCE_TAB_KEYS;
  if (!Array.isArray(user.fluence_tabs)) return keys.slice();
  return keys.filter(k => user.fluence_tabs.includes(k));
}
export function canOpenFluenceTab(user, key) {
  return fluenceTabsOf(user).includes(key);
}
// May this login change what is in a kit and its prescription? A Planning role,
// with a tab ticked that a kit is edited from.
export function canEditFluenceKits(user) {
  return canPlan(user) && KIT_EDIT_TABS.some(k => canOpenFluenceTab(user, k));
}

// A login whose ticked modules are ALL Fluence — a customer's own login. It
// opens the Fluence module and nothing of Colour Impressions: not the shared
// Cutting board a Planning or Production role otherwise reaches, not the bell,
// the messenger or the plant's figures. The server answers it the same way
// (server/src/access.js), so a tick in Masters → Users is the whole switch.
export function isFluenceOnly(user) {
  if (!user || user.role === 'admin') return false;
  return Array.isArray(user.modules) && user.modules.every(k => FLUENCE_KEYS.includes(k));
}

// Live Floor sub-stations — the 10 production sections a Live-Floor login can be
// dedicated to. users.sections is NULL (= every station) or an array of these
// keys. Mirrors SECTIONS in server/src/routes/floor.js. Sorting + Pasting run as
// one combined station in the app (path /floor/sort-paste).
export const FLOOR_SECTIONS = [
  { key: 'cutting', label: 'Cutting', path: '/floor/cutting' },
  { key: 'printing', label: 'Printing', path: '/floor/printing' },
  { key: 'coating', label: 'Coating', path: '/floor/coating' },
  { key: 'lamination', label: 'Lamination', path: '/floor/lamination' },
  { key: 'foiling', label: 'Foiling', path: '/floor/foiling' },
  { key: 'embossing', label: 'Embossing', path: '/floor/embossing' },
  { key: 'die_cutting', label: 'Die Cutting', path: '/floor/die_cutting' },
  { key: 'sorting', label: 'Sorting', path: '/floor/sort-paste' },
  { key: 'pasting', label: 'Pasting', path: '/floor/sort-paste' },
];

// Who may do planning-side work — Planning, Artwork and Job Cards, including
// every gang / combined-run action. Mirrors PLANNING_ROLES in server/src/auth.js
// and must stay identical to it: this list only decides what the UI offers, and
// offering a button the server refuses is how a user ends up staring at a bare
// "Your role (production) cannot perform this action" toast.
// gang-role-parity.test.js fails the build if the two lists drift apart.
export const PLANNING_ROLES = ['admin', 'planner', 'production'];
// Cutting is the shared board-material control point: Production needs to
// execute it, Planning needs to monitor it, and MD/Plant admins supervise it.
// Other Live-Floor stations remain narrowed by users.sections.
export const CUTTING_ACCESS_ROLES = ['admin', 'planner', 'production'];

// Can this user do planning-side work? The one predicate every gang, planning,
// artwork and job-card control gates on.
export function canPlan(user) {
  return PLANNING_ROLES.includes(user?.role);
}

// Can this user open this module? NULL/undefined modules = unrestricted.
export function canAccess(user, moduleKey) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const fluence = FLUENCE_KEYS.includes(moduleKey);
  // A customer's login: the Fluence module, when ticked, and nothing else.
  if (isFluenceOnly(user)) return fluence && user.modules.length > 0;
  if (TICK_ONLY_MODULES.includes(moduleKey)) return Array.isArray(user.modules) && user.modules.includes(moduleKey);
  if (moduleKey === 'floor' && CUTTING_ACCESS_ROLES.includes(user.role)) return true;
  if (user.modules == null) return true;
  // Either Fluence key opens the one Fluence module.
  if (fluence) return user.modules.some(k => FLUENCE_KEYS.includes(k));
  return user.modules.includes(moduleKey);
}

// Can this user open this Live-Floor station? NULL sections = every station.
// Admins and unrestricted logins always pass. Only meaningful once the `floor`
// module is granted — the section list narrows within Live Floor.
export function canAccessSection(user, sectionKey) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (isFluenceOnly(user)) return false;
  if (sectionKey === 'cutting' && CUTTING_ACCESS_ROLES.includes(user.role)) return true;
  if (user.sections == null) return true;
  return user.sections.includes(sectionKey);
}

// Which module does a pathname belong to? Longest matching path wins,
// so /print-planning doesn't fall through to a shorter prefix.
export function moduleForPath(pathname) {
  const hit = [...MODULES]
    .sort((a, b) => b.path.length - a.path.length)
    .find(m => {
      const paths = [m.path, ...(m.aliases || [])];
      return paths.some(path => path === '/' ? pathname === '/' : pathname === path || pathname.startsWith(path + '/'));
    });
  return hit?.key ?? null;
}

// First place this user is allowed to land after login / a blocked route.
// An explicit landing_path wins (each login opens straight to its own board);
// otherwise fall back to the first module the user may open.
//
// A landing_path is a convenience, never a grant. Honour it only when the
// account actually holds the module that path belongs to — this function is
// also the target the App.jsx module gate redirects a blocked route to, so
// returning a path the user cannot open bounces them back here forever and
// locks the login out of the whole ERP.
export function firstAllowedPath(user) {
  if (user?.landing_path) {
    const mod = moduleForPath(user.landing_path);
    if (mod == null || canAccess(user, mod)) return user.landing_path;
  }
  const m = MODULES.find(x => canAccess(user, x.key));
  return m?.path ?? '/login';
}
