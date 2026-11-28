// Who may do what in GeneralAccounting (design 2026-11-20 §7): the ONE table. The screens read it to hide what a login cannot do,
// and the server reads it to refuse what a login may not do (ga-access.js, through ga-rules.js, which re-exports it). With one
// table behind both, a screen never offers a button the server will refuse, and never hides one it would accept. The server
// still refuses regardless: this is the cosmetic half (spec §8.2).
//
// Pure ESM, no React, no DOM, no imports: the server tests import this file by relative path and the browser bundles
// it as written. Own-property checks are Object.prototype.hasOwnProperty.call, never Object.hasOwn: this runs in the
// browser, whose baseline in this ERP predates it and which Vite does not polyfill (ga-wiring.test.js holds all
// client code to that).

// ── Who may do what (design §7) ──────────────────────────────────────────────────────────────
// The nine roles, in the order a grant keeps them. The first four are the books' own; the other five are the stakeholders:
// the owner (the MD, who may do everything), finance staff (entries and bank matching), a department head (reads, budgets
// and assigns within the departments of the grant's scope), the auditor (reads and audits) and the advisor (the external
// CA: compliance and proposing rules).
export const GA_ROLES = Object.freeze([
  'viewer', 'accountant', 'approver', 'admin', 'owner', 'finance_staff', 'department_head', 'auditor', 'advisor',
]);

// Which roles hold each capability, a row of the design's table each. There is no 'export' here: every role may export,
// and the grant's can_export flag decides. A department head's view and budget are limited to the grant's scope, which is
// not a capability but a property of the grant: gaRequire (ga-access.js) refuses a scoped grant unless the route filters
// to its scope.
const GA_ALL = ['viewer', 'accountant', 'approver', 'admin', 'owner', 'finance_staff', 'department_head', 'auditor', 'advisor'];
const GA_CAPABILITY_ROLES = Object.freeze({
  view: GA_ALL,                                                                   // read the books (a department head: scoped)
  enter: ['accountant', 'approver', 'owner', 'finance_staff'],                    // drafts, bills, receipts, payments
  ledger: ['accountant', 'admin', 'owner'],                                       // chart of accounts, dimensions
  import: ['accountant', 'admin', 'owner'],                                       // Tally, spreadsheets, statements
  approve: ['approver', 'owner'],
  admin: ['admin', 'owner'],                                                      // access, approval rules, months, automation policy
  reconcile: ['accountant', 'owner', 'finance_staff'],                            // bank matching, reconciliation
  compliance: ['accountant', 'owner', 'advisor'],                                 // calendar, returns data, record filed
  rule_propose: ['accountant', 'admin', 'owner', 'advisor'],
  rule_review: ['accountant', 'admin', 'owner'],                                  // maker ≠ checker
  budget: ['accountant', 'admin', 'owner', 'department_head'],                    // a department head: scoped
  collaborate: GA_ALL,                                                            // comment, upload, download
  assign: ['accountant', 'approver', 'admin', 'owner', 'finance_staff', 'department_head'],   // tasks
  integrate: ['accountant', 'admin', 'owner'],                                    // posting rules, runs
  audit: ['accountant', 'approver', 'admin', 'owner', 'auditor'],                 // activity log, audit pack
});

// Every capability the table names, in its order.
export const GA_CAPABILITIES = Object.freeze(Object.keys(GA_CAPABILITY_ROLES));

const gaKnown = cap => Object.prototype.hasOwnProperty.call(GA_CAPABILITY_ROLES, cap);

// Roles combine (the MD holds owner, approver and admin), so a login holds a capability when ANY of its roles does.
// Anything unrecognised is no: an unknown capability, an unknown role, an empty list, or something that is not a list at all.
export function gaCan(roles, cap) {
  if (!Array.isArray(roles) || !gaKnown(cap)) return false;
  return GA_CAPABILITY_ROLES[cap].some(role => roles.includes(role));
}

// The roles that hold a capability, as a new list (none for a capability the table does not name): who is told when an entry
// waits for an Approver is everyone whose grant holds `approve`, the owner included.
export function gaRolesWith(cap) {
  return gaKnown(cap) ? [...GA_CAPABILITY_ROLES[cap]] : [];
}
