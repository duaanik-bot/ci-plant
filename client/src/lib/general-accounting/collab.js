// General Accounting — collaboration and access, the pure half (design 2026-11-20 §8.7; master design rows A "stakeholders", B32,
// B63, C4): the records a comment, a task or a document can sit on and where each one opens; who may do what with them (the
// outside reviewers, an auditor or the external CA, comment and download and change nothing); the version comparison of an audit
// row (the edit log, field by field); the terms of a grant (a department scope, a last day, a title); and the words a share carries.
//
// One file for both halves of the app: the server imports it by relative path (ga-collab.js, ga-admin.js) and the browser bundles
// it as written, so a screen never offers what the server refuses, and the server never says a sentence the screen did not expect.
// Pure ESM, no React, no DOM; it imports only its neighbours (caps.js, fy.js, money.js), which import nothing. No Object.hasOwn: the
// ERP's browser baseline predates it (ga-wiring.test.js holds all client code to that).
import { gaCan } from './caps.js';
import { gaIsValidDate } from './fy.js';
import { gaFormatINR } from './money.js';

const has = (object, key) => object != null && Object.prototype.hasOwnProperty.call(object, key);
const GA_INT4_MAX = 2147483647;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// A row id, as a number or its digits, or null. The same rule as the server's gaIdOf (ga-masters.js).
export function gaCollabId(value) {
  const n = typeof value === 'number' ? value : (typeof value === 'string' && /^[0-9]{1,10}$/.test(value) ? Number(value) : NaN);
  return Number.isInteger(n) && n >= 1 && n <= GA_INT4_MAX ? n : null;
}

// A calendar day for the screen, '19 Nov 2026', read from the text (never through a Date, which moves a day west of Greenwich).
export function gaDayText(day) {
  if (!gaIsValidDate(day)) return '—';
  const [year, month, date] = day.split('-');
  return `${date} ${MONTHS[Number(month) - 1]} ${year}`;
}

// ── The records ─────────────────────────────────────────────────────────────────────────────────────────────────────────
// The kinds of record the panel sits on (the S7a brief, and S10's fixed assets), named as the audit log, ga_comments, ga_tasks and
// ga_links name them: the History tab reads the audit rows of (entity, entity_id), so a slice that audits its record under one of
// these names gets its history for nothing.
export const GA_RECORD_ENTITIES = Object.freeze({
  voucher: Object.freeze({ label: 'Voucher', noun: 'voucher' }),
  bill: Object.freeze({ label: 'Bill', noun: 'bill' }),
  bank_recon: Object.freeze({ label: 'Bank reconciliation', noun: 'bank reconciliation' }),
  compliance_item: Object.freeze({ label: 'Compliance item', noun: 'compliance item' }),
  budget: Object.freeze({ label: 'Budget', noun: 'budget' }),
  tax_rule: Object.freeze({ label: 'Tax rule', noun: 'tax rule' }),
  document: Object.freeze({ label: 'Document', noun: 'document' }),
  ledger: Object.freeze({ label: 'Ledger', noun: 'ledger' }),
  asset: Object.freeze({ label: 'Fixed asset', noun: 'fixed asset' }),
});
export const GA_RECORD_KINDS = Object.freeze(Object.keys(GA_RECORD_ENTITIES));
export const gaIsRecordEntity = entity => typeof entity === 'string' && has(GA_RECORD_ENTITIES, entity);
export const gaRecordLabel = entity => (gaIsRecordEntity(entity) ? GA_RECORD_ENTITIES[entity].label : 'Record');
export const gaRecordNoun = entity => (gaIsRecordEntity(entity) ? GA_RECORD_ENTITIES[entity].noun : 'record');

// Where a record opens in the app, as a path. A voucher opens itself, a ledger its statement, a bill the voucher that raised it; every
// other record opens My work with its panel drawn over it (?record=<entity>:<id>), so every record has an address a share can carry.
// `extra` is what the server knows of the record (a bill's voucher_id).
export function gaRecordPath(entity, id, extra = {}) {
  const n = gaCollabId(id);
  if (!gaIsRecordEntity(entity) || n == null) return '/general-accounting/my-work';
  if (entity === 'voucher') return `/general-accounting/vouchers/${n}`;
  if (entity === 'ledger') return `/general-accounting/reports/ledger?ledger=${n}`;
  if (entity === 'bill' && gaCollabId(extra?.voucher_id) != null) return `/general-accounting/vouchers/${gaCollabId(extra.voucher_id)}`;
  return `/general-accounting/my-work?record=${entity}:${n}`;
}

// ?record=<entity>:<id> read back: { entity, id } or null.
export function gaRecordFromQuery(text) {
  const m = typeof text === 'string' ? /^([a-z_]+):([0-9]{1,10})$/.exec(text) : null;
  if (!m || !gaIsRecordEntity(m[1])) return null;
  const id = gaCollabId(m[2]);
  return id == null ? null : { entity: m[1], id };
}

// ── Who may do what with a record's people ─────────────────────────────────────────────────────────────────────────────────
// The outside reviewers (design §7): the auditor and the advisor (the external CA). Read-only: they read, comment and download, and
// change nothing — no upload, no attaching, no task to give.
export const GA_REVIEWER_ROLES = Object.freeze(['auditor', 'advisor']);
// A login whose every role on the book is a reviewer's.
export const gaIsReviewer = roles => Array.isArray(roles) && roles.length > 0 && roles.every(role => GA_REVIEWER_ROLES.includes(role));

// What a login may do on a record's panel, from its roles on the record's book (caps.js: collaborate, assign).
export function gaCollabCan(roles) {
  const collaborate = gaCan(roles, 'collaborate');
  const reviewer = gaIsReviewer(roles);
  return Object.freeze({ comment: collaborate, download: collaborate, upload: collaborate && !reviewer, assign: gaCan(roles, 'assign'), reviewer });
}

// What a login may do with one task: mark it done (the person it is for, the person who gave it, or an admin of the book) or cancel
// it (the person who gave it, or an admin). Only an open task. `userId` is the login's id.
export function gaTaskCan(task, userId, roles) {
  const open = task?.status === 'open';
  const me = gaCollabId(userId);
  const mine = me != null && gaCollabId(task?.assignee_id) === me;
  const gave = me != null && gaCollabId(task?.created_by_id) === me;
  const admin = gaCan(roles, 'admin');
  return Object.freeze({ done: open && (mine || gave || admin), cancel: open && (gave || admin) });
}

// Who may take a document off a record: whoever put it there or uploaded it, or an admin of the book; never a reviewer, and never
// from a posted voucher, whose evidence stays with it (posted entries are immutable; the database's ga_link_guard holds it too).
export function gaUnlinkCan({ link, document, userId, roles, locked }) {
  if (locked || gaIsReviewer(roles) || !gaCan(roles, 'collaborate')) return false;
  const me = gaCollabId(userId);
  if (gaCan(roles, 'admin')) return true;
  return me != null && (gaCollabId(link?.linked_by_id) === me || gaCollabId(document?.uploaded_by_id) === me);
}

// ── Comments and tasks ──────────────────────────────────────────────────────────────────────────────────────────────────────
export const GA_COMMENT_MAX = 4000;
export const GA_TASK_TITLE_MAX = 200;
export const GA_TASK_DETAILS_MAX = 2000;
export const GA_REASON_MAX = 500;

// When a task is due, in words, against `today` ('YYYY-MM-DD'): { text, overdue, soon }.
export function gaTaskDue(task, today) {
  const due = task?.due_on;
  if (!gaIsValidDate(due)) return { text: 'No due date', overdue: false, soon: false };
  const open = task?.status === 'open';
  if (!gaIsValidDate(today) || !open) return { text: `Due ${gaDayText(due)}`, overdue: false, soon: false };
  if (due < today) return { text: `Overdue · was due ${gaDayText(due)}`, overdue: true, soon: false };
  if (due === today) return { text: 'Due today', overdue: false, soon: true };
  return { text: `Due ${gaDayText(due)}`, overdue: false, soon: false };
}

export const GA_TASK_STATUS = Object.freeze({ open: 'Open', done: 'Done', cancelled: 'Cancelled' });

// ── Documents ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
// 15 MB, the table's CHECK (ga_documents.size_bytes and content).
export const GA_DOC_MAX_BYTES = 15728640;
export const GA_DOC_KINDS = Object.freeze([
  Object.freeze({ key: 'bill', label: 'Bill' }),
  Object.freeze({ key: 'invoice', label: 'Invoice' }),
  Object.freeze({ key: 'receipt', label: 'Receipt' }),
  Object.freeze({ key: 'bank_statement', label: 'Bank statement' }),
  Object.freeze({ key: 'contract', label: 'Contract' }),
  Object.freeze({ key: 'filing_ack', label: 'Filing acknowledgement' }),
  Object.freeze({ key: 'tally_export', label: 'Tally export' }),
  Object.freeze({ key: 'other', label: 'Other' }),
]);
export const gaDocKindLabel = kind => GA_DOC_KINDS.find(k => k.key === kind)?.label ?? 'Other';

// The files a record takes, by extension, and what each is served as. Nothing that runs in a browser (HTML, SVG, scripts) is on it.
const GA_DOC_TYPES = Object.freeze({
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  tif: 'image/tiff', tiff: 'image/tiff', csv: 'text/csv', txt: 'text/plain', xml: 'application/xml', json: 'application/json',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
});
export const GA_DOC_ACCEPT = Object.keys(GA_DOC_TYPES).map(ext => `.${ext}`).join(',');

// A file's extension and what it is served as, from its name: { ext, mime }, or null for a file the books do not take.
export function gaDocTypeOf(fileName) {
  const m = typeof fileName === 'string' ? /\.([A-Za-z0-9]{1,5})$/.exec(fileName.trim()) : null;
  const ext = m ? m[1].toLowerCase() : '';
  return has(GA_DOC_TYPES, ext) ? { ext, mime: GA_DOC_TYPES[ext] } : null;
}

// How a document can be looked at in the page: 'pdf', 'image', or null (download it instead). TIFF is kept but no browser draws it.
export function gaDocPreview(mime) {
  if (mime === 'application/pdf') return 'pdf';
  return /^image\/(png|jpeg|gif|webp)$/.test(String(mime ?? '')) ? 'image' : null;
}

// What is wrong with a file before it is sent, as a sentence, or ''.
export function gaDocProblem({ name, size } = {}) {
  if (typeof name !== 'string' || !name.trim()) return 'Choose a file.';
  if (!gaDocTypeOf(name)) return 'The books keep PDFs, pictures (PNG, JPEG, GIF, WebP, TIFF), spreadsheets, Word files, CSV, text, XML and JSON.';
  if (!Number.isSafeInteger(size) || size <= 0) return 'That file is empty.';
  if (size > GA_DOC_MAX_BYTES) return 'That file is larger than 15 MB.';
  return '';
}

// A size for the screen: '980 B', '14.2 KB', '1.4 MB'.
export function gaSizeText(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ── The edit log: one audit row's record before and after, compared field by field ──────────────────────────────────────────
// A record as the audit log keeps it (a voucher with its lines and tax rows, a grant, a rule…) is flattened into its leaves, each
// named by a path ('narration', 'lines[2].debit_paise', 'lines[2].dims.4'), and the two sides are compared leaf by leaf. Nothing
// (null, absent, an empty list or object) is one thing: a field that goes from nothing to a value is added, the other way removed.
// A voucher's lines are named by their line_no (which is then not repeated inside the line), every other list by place. A list of
// plain values (the roles of a grant) is one value. Left out: updated_at, which moves with every save and says nothing, and a row's
// own id, which is the app's and never a person's change. A first version lists what it holds, but no amount of nothing (a debit
// line's credit of ₹0.00).
const GA_DIFF_SKIP = new Set(['updated_at', 'id']);
const GA_DIFF_MAX = 400;

function gaLeaves(value, path, out, skip = GA_DIFF_SKIP) {
  if (value === null || value === undefined) return;
  if (Array.isArray(value)) {
    if (value.length === 0) return;
    if (value.every(v => v === null || typeof v !== 'object')) { out.set(path, value); return; }
    // A voucher's lines are numbered (line_no, once each); every other list (tax rows, which may share a line_no) by its place.
    const byLine = /(^|\.)lines$/.test(path) && value.every(v => v && typeof v === 'object' && Number.isInteger(v.line_no))
      && new Set(value.map(v => v.line_no)).size === value.length;
    const inner = byLine ? new Set([...GA_DIFF_SKIP, 'line_no']) : GA_DIFF_SKIP;
    value.forEach((v, i) => gaLeaves(v, `${path}[${byLine ? v.line_no : i + 1}]`, out, inner));
    return;
  }
  if (typeof value === 'object') {
    for (const key of Object.keys(value)) {
      if (skip.has(key)) continue;
      gaLeaves(value[key], path ? `${path}.${key}` : key, out);
    }
    return;
  }
  if (path) out.set(path, value);
}

const gaSameValue = (a, b) => (Array.isArray(a) || Array.isArray(b) ? JSON.stringify(a) === JSON.stringify(b) : a === b);

// What kind of value a leaf holds, from its path: 'money' (paise), 'ledger' (a ledger id), 'dimension_value' (a value id under a
// line's dims, its dimension's id beside it), 'dimension_values' (the value ids of a scope), 'date', 'bool', 'list' or 'text'.
function gaValueType(path, value) {
  const parts = path.split('.');
  const last = parts[parts.length - 1].replace(/\[[0-9]+\]$/, '');
  const parent = parts.length > 1 ? parts[parts.length - 2].replace(/\[[0-9]+\]$/, '') : '';
  if (parent === 'dims' && /^[0-9]+$/.test(last)) return 'dimension_value';
  if (last === 'dimension_values') return 'dimension_values';
  if (/_paise$/.test(last)) return 'money';
  if (last === 'ledger_id' || last === 'party_ledger_id') return 'ledger';
  if (typeof value === 'boolean') return 'bool';
  if (Array.isArray(value)) return 'list';
  if (typeof value === 'string' && gaIsValidDate(value)) return 'date';
  return 'text';
}

// The two sides compared: { changes: [{ path, label, kind: 'added'|'removed'|'changed', before, after, value_type, dimension_id }],
// total, truncated }. At most `max` changes are listed (a new Opening voucher's every line is "added"); `total` counts them all.
export function gaAuditDiff(before, after, { max = GA_DIFF_MAX } = {}) {
  const was = new Map();
  const now = new Map();
  gaLeaves(before ?? null, '', was);
  gaLeaves(after ?? null, '', now);
  const paths = [...now.keys(), ...[...was.keys()].filter(p => !now.has(p))];
  const changes = [];
  let total = 0;
  for (const path of paths) {
    const a = was.has(path) ? was.get(path) : null;
    const b = now.has(path) ? now.get(path) : null;
    if (was.has(path) && now.has(path) && gaSameValue(a, b)) continue;
    const kind = !was.has(path) ? 'added' : !now.has(path) ? 'removed' : 'changed';
    const valueType = gaValueType(path, b ?? a);
    if (kind !== 'changed' && valueType === 'money' && (b ?? a) === 0) continue;
    total += 1;
    if (changes.length >= max) continue;
    const change = { path, label: gaDiffLabel(path), kind, before: a, after: b, value_type: valueType };
    if (valueType === 'dimension_value') change.dimension_id = Number(path.split('.').pop());
    changes.push(change);
  }
  return { changes, total, truncated: total > changes.length };
}

// The words for a field of a record, in the app's own vocabulary; anything unnamed is its key in plain words.
const GA_FIELD_LABELS = Object.freeze({
  number: 'Number', voucher_type: 'Type', voucher_date: 'Date', status: 'Status', narration: 'Narration', reference: 'Reference',
  total_paise: 'Total', party_ledger_id: 'Party', ledger_id: 'Ledger', debit_paise: 'Debit', credit_paise: 'Credit',
  bill_ref: 'Bill reference', bill_date: 'Bill date', due_date: 'Due date', dims: 'Dimensions', line_no: 'Line',
  submitted_by: 'Sent for approval by', submitted_at: 'Sent for approval at', approved_by: 'Approved by', approved_at: 'Approved at',
  posted_by: 'Posted by', posted_at: 'Posted at', self_approved: 'Self-approved', last_reject_reason: 'Reason sent back',
  last_rejected_by: 'Sent back by', last_rejected_at: 'Sent back at', reversal_of_id: 'Reverses voucher', reversed_by_id: 'Reversed by voucher',
  replaces_voucher_id: 'Re-enters voucher', created_by: 'Made by', created_at: 'Made at', period_id: 'Month',
  roles: 'Roles', can_export: 'May export', scope: 'Limited to', dimension_values: 'Departments', expires_on: 'Access until', title: 'Title',
  user_name: 'Login', email: 'E-mail', mode: 'When an Approver is needed', limit_paise: 'Limit', rule_key: 'Rule',
  name: 'Name', code: 'Code', group_id: 'Group', parent_id: 'Under', active: 'Switched on', notes: 'Notes', manual_entry: 'Hand-typed entries',
  gstin: 'GSTIN', pan: 'PAN', state_code: 'State', credit_days: 'Credit days', credit_limit: 'Credit limit', tags: 'Tags',
  taxes: 'Tax row', tax_kind: 'Tax', direction: 'Direction', hsn_sac: 'HSN/SAC', taxable_value_paise: 'Taxable value', rate: 'Rate',
  cgst_paise: 'CGST', sgst_paise: 'SGST', igst_paise: 'IGST', cess_paise: 'Cess', withheld_paise: 'Withheld', place_of_supply: 'Place of supply',
  supply_type: 'Supply type', party_gstin: 'Party GSTIN', party_pan: 'Party PAN', reverse_charge: 'Reverse charge',
  itc_eligibility: 'Input tax credit', section_code: 'Section', document_ids: 'Documents', file_name: 'File', kind: 'Kind', size_bytes: 'Size',
  entity: 'Record', entity_id: 'Record id', body: 'Comment', assignee: 'Assigned to', due_on: 'Due', details: 'Details',
  version: 'Version', effective_from: 'In force from', effective_to: 'In force until', params: 'Parameters', applicability: 'Applies to',
  source_url: 'Source', confidence: 'Confidence', amount_paise: 'Amount', lines: 'Line',
});
const gaWords = key => {
  const plain = String(key).replace(/_paise$/, '').replace(/_/g, ' ').trim();
  return plain ? plain[0].toUpperCase() + plain.slice(1) : String(key);
};

// A path in words: 'lines[2].debit_paise' → 'Line 2 · Debit', 'taxes[1].igst_paise' → 'Tax row 1 · IGST', 'lines[2].dims.4' →
// 'Line 2 · Dimension 4' (the screen puts the dimension's name in), 'scope.dimension_values' → 'Limited to · Departments'.
export function gaDiffLabel(path) {
  const parts = String(path ?? '').split('.').filter(Boolean);
  const words = [];
  for (let i = 0; i < parts.length; i += 1) {
    const m = /^([^[\]]+)(?:\[([0-9]+)\])?$/.exec(parts[i]);
    const key = m ? m[1] : parts[i];
    const index = m && m[2] ? m[2] : null;
    if (i > 0 && parts[i - 1].replace(/\[[0-9]+\]$/, '') === 'dims' && /^[0-9]+$/.test(key)) { words.push(`Dimension ${key}`); continue; }
    if (key === 'dims' && i < parts.length - 1) continue;
    const word = has(GA_FIELD_LABELS, key) ? GA_FIELD_LABELS[key] : gaWords(key);
    words.push(index ? `${word} ${index}` : word);
  }
  return words.join(' · ') || 'Record';
}

// One side of a change, as the screen writes it. `names` is what the server sent beside the comparison: { ledgers, dimensions,
// dimension_values }, each id → name. Nothing is '—'.
export function gaDiffValueText(value, valueType, names = {}) {
  if (value === null || value === undefined || value === '') return '—';
  const nameOf = (table, id) => (names?.[table] && has(names[table], String(id)) ? names[table][String(id)] : null);
  switch (valueType) {
    case 'money': return typeof value === 'number' ? gaFormatINR(value) : String(value);
    case 'ledger': return nameOf('ledgers', value) ?? `Ledger #${value}`;
    case 'dimension_value': return nameOf('dimension_values', value) ?? `#${value}`;
    case 'dimension_values': return (Array.isArray(value) ? value : [value]).map(id => nameOf('dimension_values', id) ?? `#${id}`).join(', ');
    case 'date': return gaDayText(value);
    case 'bool': return value ? 'Yes' : 'No';
    case 'list': return (Array.isArray(value) ? value : [value]).map(v => String(v)).join(', ');
    default:
      if (typeof value === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}T/.test(value)) return value.replace('T', ' ').slice(0, 16);
      return typeof value === 'object' ? JSON.stringify(value) : String(value);
  }
}

// A change's label with the dimension's own name in it, where it is one.
export function gaChangeLabel(change, names = {}) {
  if (change?.value_type === 'dimension_value' && change.dimension_id != null) {
    const dimension = names?.dimensions && has(names.dimensions, String(change.dimension_id)) ? names.dimensions[String(change.dimension_id)] : null;
    if (dimension) return String(change.label).replace(`Dimension ${change.dimension_id}`, dimension);
  }
  return change?.label ?? '';
}

// The ids a comparison names, for the server to look up: { ledgers, dimensions, dimension_values }, each a list, once each.
export function gaDiffRefs(changes) {
  const ledgers = new Set();
  const dimensions = new Set();
  const values = new Set();
  const take = (set, v) => { const id = gaCollabId(v); if (id != null) set.add(id); };
  for (const c of Array.isArray(changes) ? changes : []) {
    for (const v of [c.before, c.after]) {
      if (c.value_type === 'ledger') take(ledgers, v);
      if (c.value_type === 'dimension_value') take(values, v);
      if (c.value_type === 'dimension_values') for (const id of Array.isArray(v) ? v : [v]) take(values, id);
    }
    if (c.value_type === 'dimension_value') take(dimensions, c.dimension_id);
  }
  return { ledgers: [...ledgers], dimensions: [...dimensions], dimension_values: [...values] };
}

// What an audit row's action is called, for the kinds of record the voucher detail does not already name (setup.js gaActionLabel
// has the voucher's, the ledger's and the rest of the core's). An action nobody named is its word.
const GA_HISTORY_ACTIONS = Object.freeze({
  budget: { create: 'Budget made', edit: 'Edited', submit: 'Sent for approval', approve: 'Approved', reject: 'Sent back', archive: 'Archived', revise: 'New version made' },
  tax_rule: { propose: 'Proposed', review: 'Reviewed', approve: 'Approved', reject: 'Rejected', retire: 'Retired', create: 'Proposed' },
  compliance_item: { create: 'Added', status: 'Status changed', prepare: 'Prepared', file: 'Recorded as filed', edit: 'Edited' },
  bill: { create: 'Raised', cancel: 'Cancelled', edit: 'Edited' },
  bank_recon: { create: 'Started', complete: 'Completed', edit: 'Edited' },
  document: { upload: 'Uploaded', link: 'Attached to a record', unlink: 'Taken off a record', download: 'Downloaded', edit: 'Edited' },
  comment: { create: 'Comment added' },
  task: { create: 'Task given', done: 'Task done', cancel: 'Task cancelled' },
});
export function gaHistoryAction(entity, action) {
  const table = has(GA_HISTORY_ACTIONS, entity) ? GA_HISTORY_ACTIONS[entity] : null;
  if (table && has(table, action)) return table[action];
  return gaWords(String(action ?? ''));
}

// Where an audit row came from, in words (ga-audit.js GA_AUDIT_SOURCES).
export const GA_SOURCE_LABELS = Object.freeze({
  ui: 'On screen', automation: 'Automation', import: 'Import', integration: 'Integration', system: 'System', api: 'API',
});

// ── The terms of a grant (design §6.1): a department scope, a last day, a title ─────────────────────────────────────────────
export const GA_TITLE_MAX = 60;
export const GA_SCOPE_MAX = 200;

// A grant's scope as it is kept: {} for the whole book, or { dimension_values: [ids] }, the ids once each and in order.
export function gaScopeIds(scope) {
  const raw = scope && typeof scope === 'object' && !Array.isArray(scope) ? scope.dimension_values : null;
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map(gaCollabId).filter(id => id != null))].sort((a, b) => a - b);
}
export const gaScopeOfIds = ids => (Array.isArray(ids) && ids.length ? { dimension_values: [...new Set(ids)].sort((a, b) => a - b) } : {});

// What a grant's body says of its terms, checked and in the shape it is kept — and only what it says: a term left out is not in the
// answer (the server then keeps what the grant has, as it does for can_export, ruling R31). null is "none" for each: the whole book,
// no last day, no title.
//   { ok: true, terms: { scope?, expires_on?, title? } }   or   { ok: false, field, message }
// Whether a last day may be in the past is gaTermsPastProblem's: that depends on what the grant already holds.
export function gaTermsChange(input = {}) {
  const terms = {};
  const body = input && typeof input === 'object' ? input : {};
  if (body.scope !== undefined) {
    const scope = body.scope;
    if (scope === null) terms.scope = {};
    else if (typeof scope !== 'object' || Array.isArray(scope)) {
      return { ok: false, field: 'scope', message: 'A scope names the departments a grant is limited to: { dimension_values: [ids] }.' };
    } else {
      const extra = Object.keys(scope).filter(key => key !== 'dimension_values');
      if (extra.length) return { ok: false, field: 'scope', message: 'A scope names department values and nothing else.' };
      const raw = scope.dimension_values;
      if (raw != null && !Array.isArray(raw)) return { ok: false, field: 'scope', message: 'The departments of a scope are a list.' };
      const list = Array.isArray(raw) ? raw : [];
      if (list.some(v => gaCollabId(v) == null)) return { ok: false, field: 'scope', message: 'A department in the scope is not one of the books\' values.' };
      const ids = [...new Set(list.map(gaCollabId))].sort((a, b) => a - b);
      if (ids.length > GA_SCOPE_MAX) return { ok: false, field: 'scope', message: `A scope names ${GA_SCOPE_MAX} values at most.` };
      terms.scope = ids.length ? { dimension_values: ids } : {};
    }
  }
  if (body.expires_on !== undefined) {
    const day = body.expires_on;
    if (day === null || day === '') terms.expires_on = null;
    else if (!gaIsValidDate(day)) return { ok: false, field: 'expires_on', message: 'Write the last day of access as a date, YYYY-MM-DD.' };
    else terms.expires_on = day;
  }
  if (body.title !== undefined) {
    const title = body.title;
    if (title === null) terms.title = null;
    else if (typeof title !== 'string') return { ok: false, field: 'title', message: 'A title is text, like External CA.' };
    else {
      const clean = title.replace(/\s+/g, ' ').trim();
      if (/[\u0000-\u001f\u007f]/.test(clean)) return { ok: false, field: 'title', message: "The title has a character that can't be used." };
      if (clean.length > GA_TITLE_MAX) return { ok: false, field: 'title', message: `A title is ${GA_TITLE_MAX} characters at most.` };
      terms.title = clean || null;
    }
  }
  return { ok: true, terms };
}

// A last day that is being set (not the one the grant already holds) must be today or later: a day in the past would end the access
// at once, which is a revoke. The sentence, or ''.
export function gaTermsPastProblem(next, had, today) {
  const day = next?.expires_on;
  if (day == null || day === (had?.expires_on ?? null) || !gaIsValidDate(today)) return '';
  return day < today ? "The last day of access can't be in the past. To take the access away now, revoke it." : '';
}

// Whether a grant (its roles and terms) runs the book: it holds the admin capability (admin or owner), for the whole book, with no
// last day. A book keeps at least one of these (GA_LAST_ADMIN): a limited or a lapsing admin would one day leave nobody who can
// change a rule, a grant or a group.
export const gaRunsTheBook = grant => gaCan(grant?.roles, 'admin') && gaScopeIds(grant?.scope).length === 0 && !grant?.expires_on;

// Whether a grant has lapsed by `today` (an expired grant is no grant: ga-access.js does not read it).
export const gaGrantLapsed = (grant, today) => gaIsValidDate(grant?.expires_on) && gaIsValidDate(today) && grant.expires_on < today;

// ── The Access form ─────────────────────────────────────────────────────────────────────────────────────────────────────
// The terms the form starts from: what the stored grant says, or nothing for a new one. { scopeIds, expiresOn, title } as the
// form's own fields ('' for none).
export function gaTermsOf(grant) {
  return { scopeIds: gaScopeIds(grant?.scope), expiresOn: gaIsValidDate(grant?.expires_on) ? grant.expires_on : '', title: typeof grant?.title === 'string' ? grant.title : '' };
}
// The same for the login and the book a form has chosen, from the access list.
export function gaTermsFormOf(grants, userId, bookId) {
  const found = (Array.isArray(grants) ? grants : []).find(g => String(g.user_id) === String(userId) && String(g.book_id) === String(bookId));
  return gaTermsOf(found ?? null);
}
// The terms as the grant's body sends them. ALWAYS all three, as the form shows them (the same rule as can_export, R31: a form that
// left one out would say one thing and do another).
export function gaTermsBody({ scopeIds = [], expiresOn = '', title = '' } = {}) {
  return { scope: gaScopeOfIds(scopeIds), expires_on: gaIsValidDate(expiresOn) ? expiresOn : null, title: String(title ?? '').trim() || null };
}

// What the form says beside the departments: a limited grant reads its departments' vouchers, budgets and My work, and every page that
// needs the whole book refuses it — so roles that enter, approve or administer do nothing while it is limited.
const GA_WHOLE_BOOK_ROLES = Object.freeze(['accountant', 'approver', 'admin', 'owner', 'finance_staff']);
export function gaScopeNote(roles, scopeIds) {
  if (!Array.isArray(scopeIds) || scopeIds.length === 0) return '';
  const wide = (Array.isArray(roles) ? roles : []).filter(r => GA_WHOLE_BOOK_ROLES.includes(r));
  if (wide.length) return 'A grant limited to some departments cannot enter, approve or administer: those need the whole book. It reads its departments\' vouchers and budgets, comments, and keeps its tasks.';
  return 'This login will see only the vouchers and budgets tagged with these departments, and the tasks and comments on them.';
}

// The chips beside a grant on the access list: its title, its last day (or that it has lapsed) and its departments.
export function gaGrantChips(grant, today, valueNames = {}) {
  const chips = [];
  if (grant?.title) chips.push({ tone: 'info', text: grant.title });
  if (gaGrantLapsed(grant, today)) chips.push({ tone: 'bad', text: `Lapsed ${gaDayText(grant.expires_on)}`, title: 'An expired grant is no grant: this login no longer sees the book.' });
  else if (gaIsValidDate(grant?.expires_on)) chips.push({ tone: 'amber', text: `Until ${gaDayText(grant.expires_on)}` });
  const ids = gaScopeIds(grant?.scope);
  if (ids.length) {
    const names = ids.map(id => valueNames[String(id)] ?? `#${id}`);
    chips.push({ tone: 'slate', text: ids.length === 1 ? `Only ${names[0]}` : `Only ${ids.length} departments`, title: names.join(', ') });
  }
  return chips;
}

// One-click starting points for the stakeholders the design names: the outside CA who only reads and comments, the CA who also keeps
// the compliance work, and a department head limited to their departments. Each sets roles (and a title); nothing is saved until Save.
export const GA_GRANT_PRESETS = Object.freeze([
  Object.freeze({ key: 'ca_reader', label: 'External CA — read-only', roles: Object.freeze(['auditor']), title: 'External CA',
    hint: 'Reads the books and the activity log, comments, downloads documents. Changes nothing.' }),
  Object.freeze({ key: 'ca_advisor', label: 'External CA — compliance', roles: Object.freeze(['advisor']), title: 'External CA',
    hint: 'Reads the books, comments, downloads, keeps the compliance calendar and proposes tax rules.' }),
  Object.freeze({ key: 'dept_head', label: 'Department head', roles: Object.freeze(['department_head']), title: null,
    hint: 'Reads and budgets for the departments ticked below, and gives tasks.' }),
]);

// ── Sharing a record (master design row C2/C7: wa.me and mailto, the person's own app; General Accounting sends nothing) ─────────
// The title a share carries: the record, its book and the module. Nothing of the books goes with it but this: the address opens only
// for a login that may see the record.
export const gaShareTitle = ({ label, entity, bookName }) =>
  [label || gaRecordLabel(entity), bookName, 'General Accounting'].filter(Boolean).join(' · ');

// ── My work ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// The figures over My work, from its answer: open tasks (and how many are overdue), approvals waiting, drafts sent back, compliance
// items due within 30 days, and comments in the last 30 days.
export function gaMyWorkCounts(data, today) {
  const list = key => (Array.isArray(data?.[key]) ? data[key] : []);
  const tasks = list('tasks');
  const soon = gaIsValidDate(today) ? gaAddDaysText(today, 30) : null;
  return {
    tasks: tasks.length,
    overdue: tasks.filter(t => gaTaskDue(t, today).overdue).length,
    approvals: list('approvals').length,
    rejected: list('rejected').length,
    compliance: list('compliance').filter(c => !soon || !gaIsValidDate(c.due_on) || c.due_on <= soon).length,
    comments: list('comments').length,
  };
}

// A day `n` days after `day` (UTC arithmetic on the text: the machine's zone never moves it).
export function gaAddDaysText(day, n) {
  if (!gaIsValidDate(day) || !Number.isInteger(n)) return null;
  const [y, m, d] = day.split('-').map(Number);
  const t = new Date(0);
  t.setUTCFullYear(y, m - 1, d + n);
  const pad = (v, w = 2) => String(v).padStart(w, '0');
  return `${pad(t.getUTCFullYear(), 4)}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

// How long ago an instant was, for a comment: 'just now', '5 min ago', '3 h ago', else its day. `now` is a Date (the caller's clock).
export function gaAgoText(at, now = new Date()) {
  const when = at ? new Date(at) : null;
  if (!when || Number.isNaN(when.getTime())) return '';
  const minutes = Math.floor((now.getTime() - when.getTime()) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h ago`;
  const pad = v => String(v).padStart(2, '0');
  return gaDayText(`${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`);
}
