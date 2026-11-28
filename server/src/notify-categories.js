// ─── Notification categories — pure logic, no DB ─────────────────────────────
// The tabs in the notification centre. `notifications.kind` already carries
// everything needed to group a row, so a category is a READ-TIME map over kinds
// and not a new column: nothing to migrate, and re-filing a kind later is an
// edit to this file rather than an UPDATE across the plant's whole history.
//
// The map has two halves and the SECOND is the one that matters:
//   1. every kind the server emits lands in a NAMED category, and
//   2. a kind this file has never heard of lands in `other` — never nowhere.
// Without (2) a kind added by a later session would be filtered out of every
// tab while still counting towards the unread badge: a bell that says 3 and
// shows nothing. notify-categories.test.js reads the real route sources and
// asserts (1) for every kind actually emitted, so adding a notification without
// deciding where it belongs breaks the suite instead of the plant.

export const OTHER = 'other';

// Ordered — this IS the tab order. `other` is last because it is the fallback.
//
// `alerts` was declared with no kinds behind it, deliberately: the dashboard's
// shortage / artwork / tooling feed is computed live and writes no notification
// rows, so the tab existed and read zero until something did. A zero-count tab
// is the client's to hide; inventing the category later would have meant two
// homes for the same decision. `stock_writeon` is the first kind to land here —
// see the note beside it below.
export const CATEGORIES = Object.freeze([
  { id: 'approvals', label: 'Approvals' },
  { id: 'mentions', label: 'Mentions' },
  { id: 'messages', label: 'Messages' },
  { id: 'decisions', label: 'Decisions' },
  { id: 'quality', label: 'Quality' },
  { id: 'alerts', label: 'Plant alerts' },
  { id: OTHER, label: 'Other' },
].map(Object.freeze));

// kind → category, in ONE direction. KINDS_BY_CATEGORY is derived from it below
// so the two can never disagree about where a kind lives.
const OF_KIND = Object.freeze({
  // Somebody is waiting on a decision from the reader — the only category whose
  // rows have a live thing behind them that can still be acted on.
  xs_request: 'approvals',
  mgt_request: 'approvals',
  // A new customer PO the order intake keyed in as a draft: somebody has to
  // check it against the PO and confirm it before Planning can see it.
  new_po: 'approvals',
  // A customer's price request or counter-offer filed on the Enquiry desk from mail (enquiry-intake.js): somebody with
  // Costing has to cost it or revise the price.
  new_enquiry: 'approvals',
  // A Finance entry waiting for one of its book's Approvers to decide it.
  fin_approval: 'approvals',
  // The same, for General Accounting.
  ga_approval: 'approvals',
  // A General Accounting task someone gave this person (a record to check, a bill to chase): waiting on them,
  // like an approval, and closed from My work.
  ga_task: 'approvals',
  // Addressed at a person by name. Loud enough to pierce mute (see chat.js),
  // so loud enough to deserve its own tab rather than sitting under Messages.
  mention: 'mentions',
  chat: 'messages',
  // The answer coming back: an ask was decided, or a gate was overridden.
  xs_decision: 'decisions',
  mgt_decision: 'decisions',
  ready_override: 'decisions',
  // A Finance Approver's answer, approved or rejected, back to the maker.
  fin_decision: 'decisions',
  ga_decision: 'decisions',
  xs_cutting: 'alerts',
  xs_received: 'alerts',
  // A plate died on the press and the run is standing still. Nobody approves it —
  // CTP simply has to make another — so it is a plant alert, not an approval, and
  // it goes to management, planning, the press and CTP at once.
  plate_replacement: 'alerts',
  // A customer changed a kit, a prescription or an inner product from its own
  // Fluence login. Nobody approves it — the change is made and signed — but
  // management is told at once, so it files with the plant alerts.
  fluence_change: 'alerts',
  // …and every file it downloads from the module (a list, a report, a print).
  fluence_download: 'alerts',
  // …and every MRP it changes — flagged until management acknowledges it.
  fluence_mrp: 'alerts',
  // A stage sent back one station. It files here rather than under `approvals`
  // because the receiving station has nothing to decide — the call was already
  // made upstream and this is the answer arriving. Same shape as
  // ready_override: somebody's decision changed what a station is doing next.
  stage_sent_back: 'decisions',
  // A PO line closed short released a job's incoming board cover — the job
  // re-reads as short and needs planning again NOW. Same shape as
  // stage_sent_back: the buyer's decision changed what planning must do next,
  // and the deep link lands on the job.
  po_line_closed_replan: 'decisions',
  // Shade-card lifecycle, from the parallel shade-card wave. Every one of these
  // says "the colour the customer signed off may no longer be what we print",
  // which is a quality question and not an approval queue — including the two
  // pendency kinds, because nobody in this ERP approves them, the customer does.
  expiring: 'quality',
  expired: 'quality',
  revised: 'quality',
  pending_internal: 'quality',
  pending_customer: 'quality',
  approval_overdue: 'quality',
  artwork_changed: 'quality',
  master_changed: 'quality',
  // The four the shade-card simplification added to the same alerts feed. They
  // file here for the same reason as the rest: each one says the colour we are
  // about to print may not be the colour the customer signed. `return_overdue`
  // included — a card nobody can find is a colour nobody can check — and it is
  // deliberately NOT `alerts`, which stays kind-less by the note above.
  not_sent: 'quality',
  rejected: 'quality',
  no_age: 'quality',
  return_overdue: 'quality',
  code_mismatch: 'quality',
  // The first kind to actually land in `alerts`, and the reason that tab was
  // left declared-but-empty rather than deleted. A write-on says the warehouse
  // book and the shelf disagree — board left the building that the book did not
  // have — and the only answer is somebody walking over and counting it. That
  // is a plant alert, not an approval (nobody approves it) and not `quality`,
  // which is the colour-the-customer-signed feed.
  stock_writeon: 'alerts',
  // HR & Payroll (routes/hr-payroll.js). A month's run sent for approval, and the approver's send-back coming
  // home to whoever prepared it. Both file under decisions: the sent-back one is the answer arriving, exactly
  // like stage_sent_back; the submitted one is strictly an ask, but the approvals list is pinned to the plant's
  // three planning/XS kinds (notify-categories.test.js), so it sits beside its answer. The words never carry an
  // amount (push shows the title on a locked phone), and both link to /hr?tab=payroll&month=YYYY-MM.
  hr_run_submitted: 'decisions',
  hr_run_sent_back: 'decisions',
  // A bulk advance sheet sent to management for approval, and management sending it back (routes/hr-ledgers.js).
  // No amount in the words; both link to /hr?tab=loans&sub=bulk&sheet=<id>.
  hr_advance_sheet_submitted: 'decisions',
  hr_advance_sheet_sent_back: 'decisions',
});

// hasOwnProperty, not a bare lookup: `categoryOf('constructor')` must be `other`
// like any other unknown kind, not Object.prototype's function. Same guard, same
// reason as record-entities.entityOr400.
export function categoryOf(kind) {
  const k = typeof kind === 'string' ? kind : '';
  return Object.prototype.hasOwnProperty.call(OF_KIND, k) ? OF_KIND[k] : OTHER;
}

export const CATEGORY_IDS = Object.freeze(CATEGORIES.map(c => c.id));

export const KNOWN_KINDS = Object.freeze(Object.keys(OF_KIND).sort());

export function isCategory(id) {
  return CATEGORY_IDS.includes(typeof id === 'string' ? id : '');
}

// The kinds a category selects, for the `kind = ANY($1)` filter. `other` gets
// an EMPTY list on purpose — it is defined by exclusion (everything KNOWN_KINDS
// does not cover), so a caller filtering on it must negate KNOWN_KINDS instead.
// Returning a list here would silently mean "nothing", which is the one answer
// `other` must never give.
export function kindsFor(category) {
  const id = typeof category === 'string' ? category : '';
  if (id === OTHER || !isCategory(id)) return [];
  return KNOWN_KINDS.filter(k => OF_KIND[k] === id);
}

export const KINDS_BY_CATEGORY = Object.freeze(Object.fromEntries(
  CATEGORY_IDS.map(id => [id, Object.freeze(kindsFor(id))]),
));
