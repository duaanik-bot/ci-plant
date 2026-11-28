// General Accounting — Planning, the pure half (design 2026-11-20 §8.1; master design rows A, B1, B26–28, B31, B58, B59). The words
// the Planning screens and the server share, so a screen never offers what the server refuses and never hides what it takes:
//
//   the tabs                 Dimensions · Budgets · Budget vs actual · Recurring · Memo & reversing, at /general-accounting/planning/:tab
//   dimensions               their kinds, the natures a dimension can be asked for on, codes, a line's dimensions (as the API takes
//                            them, a ledger's defaults filled in, the ones a line lacks)
//   the ledger master        the GST registration types, MSME categories and the Udyam number's shape, cash-flow classes, tax roles,
//                            tags, and the form ↔ body of the master section of the ledger form
//   recurring entries        their frequencies, the days a schedule falls on (a 31 is always the month's last day), the next run,
//                            and the {month} / {date} words of a template's narration
//   memo and reversing       the entry classes
//   budgets                  their statuses and moves, rows of twelve months (1 = April) from the table's lines and back, an even
//                            spread, and budget against actual: which months a month, quarter, year to date or year is, and the
//                            figures of a row (variance and its percentage, favourable or adverse by the row's nature)
//
// Money is WHOLE PAISE (money.js); dates are 'YYYY-MM-DD' text, read as text (fy.js), so no timezone ever moves a day.
// PURE ESM: no React, no DOM, no clock, no bare imports. The server imports this file by relative path (ga-planning.js,
// ga-masters.js) and the browser bundles it as written. Client code: no Object.hasOwn and no .at() (ga-wiring.test.js).
import { gaIsValidDate, gaMonthsOfFy } from './fy.js';
import { GA_MAX_PAISE, gaFormatINR, gaToPaiseTyped } from './money.js';

const has = (object, key) => object != null && Object.prototype.hasOwnProperty.call(object, key);
const frozenList = list => Object.freeze(list.map(item => Object.freeze({ ...item })));
const keysOf = list => list.map(item => item.key);
const labelOf = (list, key) => list.find(item => item.key === key)?.label ?? '';
const pad2 = n => String(n).padStart(2, '0');
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ── The page ─────────────────────────────────────────────────────────────────────────────────────────────────────

export const GA_PLANNING_TABS = frozenList([
  { key: 'dimensions', label: 'Dimensions' },
  { key: 'budgets', label: 'Budgets' },
  { key: 'budget-vs-actual', label: 'Budget vs actual' },
  { key: 'recurring', label: 'Recurring' },
  { key: 'memo', label: 'Memo & reversing' },
]);

// The tab a URL names: the part of the path after /planning/ (master design §6, /planning/:tab), or ?tab= for a link made while the
// shell routed only /planning, or else the first tab. Looked up in the list, so 'constructor' is not a tab.
export function gaPlanningTab(pathname, params) {
  const after = String(pathname ?? '').replace(/\/+$/, '').split('/planning/')[1];
  const fromPath = after ? after.split('/')[0] : '';
  const fromQuery = params && typeof params.get === 'function' ? params.get('tab') ?? '' : '';
  const asked = fromPath || fromQuery;
  return GA_PLANNING_TABS.some(t => t.key === asked) ? asked : GA_PLANNING_TABS[0].key;
}
export const gaPlanningPath = tab => `/general-accounting/planning/${tab}`;

// ── Dimensions ───────────────────────────────────────────────────────────────────────────────────────────────────

export const GA_DIMENSION_KINDS = frozenList([
  { key: 'department', label: 'Department' },
  { key: 'branch', label: 'Branch' },
  { key: 'project', label: 'Project' },
  { key: 'site', label: 'Site' },
  { key: 'product_line', label: 'Product line' },
  { key: 'cost_centre', label: 'Cost centre' },
  { key: 'custom', label: 'Other' },
]);
export const GA_DIMENSION_KIND_KEYS = Object.freeze(keysOf(GA_DIMENSION_KINDS));
export const gaDimensionKindLabel = key => labelOf(GA_DIMENSION_KINDS, key) || 'Other';

// The natures of a ledger's group (ga_groups.nature), which a dimension can be asked for on (ga_dimensions.required_on).
export const GA_NATURES = frozenList([
  { key: 'expense', label: 'Expense' },
  { key: 'income', label: 'Income' },
  { key: 'asset', label: 'Asset' },
  { key: 'liability', label: 'Liability' },
]);
export const GA_NATURE_KEYS = Object.freeze(keysOf(GA_NATURES));
export const gaNatureLabel = key => labelOf(GA_NATURES, key);

// A dimension's code, as the table keeps it (ga_dimensions.code CHECK): capitals, digits and underscores, 20 at most. A value's
// code is a little freer: it may also hold a dot or a dash after its first character, 30 at most.
export const GA_DIMENSION_CODE = /^[A-Z0-9_]{1,20}$/;
export const GA_VALUE_CODE = /^[A-Z0-9][A-Z0-9_.-]{0,29}$/;
export const gaCodeText = value => (typeof value === 'string' ? value.trim().toUpperCase() : '');

// A code made from a name, for a dimension or a value typed without one: 'Die Cutting' is DIE_CUTTING. Accents are dropped, every
// run of anything else is one underscore, and it is cut to `max`. A name with nothing usable in it is X.
export function gaCodeFromName(name, max = 20) {
  const plain = String(name ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toUpperCase();
  const code = plain.replace(/[^A-Z0-9]+/g, '_').replace(/^_+/, '').slice(0, max).replace(/_+$/, '');
  return code || 'X';
}

// A line's dimensions as the API takes them: { "<dimension id>": <value id> }, both whole numbers above zero; a blank or an
// unreadable pair is left out, so a picker cleared to nothing sends nothing for its dimension.
export function gaDimsForApi(dims) {
  const out = {};
  if (dims == null || typeof dims !== 'object' || Array.isArray(dims)) return out;
  for (const [key, value] of Object.entries(dims)) {
    if (value === '' || value == null) continue;
    const dimensionId = Number(key);
    const valueId = Number(value);
    if (Number.isInteger(dimensionId) && dimensionId > 0 && Number.isInteger(valueId) && valueId > 0) out[String(dimensionId)] = valueId;
  }
  return out;
}

// One spelling of a set of dimensions, whatever order its keys came in: how two budget rows, or a row and its line, are known to be
// the same set.
export const gaDimsKey = dims => JSON.stringify(Object.entries(gaDimsForApi(dims)).sort((a, b) => Number(a[0]) - Number(b[0])));

// Whether `have` (a line's dimensions) holds every dimension `want` names, with the same value: what a budget row of `want` counts.
export function gaDimsContain(have, want) {
  const line = gaDimsForApi(have);
  return Object.entries(gaDimsForApi(want)).every(([key, valueId]) => line[key] === valueId);
}

// The switched-on dimensions that a line of this nature is asked to carry (required_on names the nature).
export const gaDimsAsked = (dimensions, nature) => (Array.isArray(dimensions) ? dimensions : [])
  .filter(d => d && d.active !== false && Array.isArray(d.required_on) && d.required_on.includes(nature));

// What a line lacks: the dimensions asked for on its nature that it is not tagged with. A warning, never a refusal (no hard blockers).
export function gaDimsMissing(dimensions, nature, dims) {
  const tagged = gaDimsForApi(dims);
  return gaDimsAsked(dimensions, nature).filter(d => !has(tagged, String(d.id)));
}

// A ledger's default dimensions filled into a line's: a dimension the line already carries keeps its value, and a default is taken
// only while its dimension and its value are both switched on (a default left behind on a ledger never puts a dead value on a line).
export function gaWithDefaultDims(dims, defaults, dimensions) {
  const out = gaDimsForApi(dims);
  const live = new Map((Array.isArray(dimensions) ? dimensions : []).filter(d => d && d.active !== false)
    .map(d => [String(d.id), new Set((d.values ?? []).filter(v => v.active !== false).map(v => v.id))]));
  for (const [key, valueId] of Object.entries(gaDimsForApi(defaults))) {
    if (has(out, key)) continue;
    if (live.get(key)?.has(valueId)) out[key] = valueId;
  }
  return out;
}

// A set of dimensions in words, in the order the dimensions are listed: 'Department: Printing · Project: Line 2 expansion (Demo)'.
// A dimension or value that is not in the list says its id, so nothing tagged is ever shown as untagged.
export function gaDimsText(dims, dimensions) {
  const tagged = gaDimsForApi(dims);
  const list = Array.isArray(dimensions) ? dimensions : [];
  const known = new Set(list.map(d => String(d.id)));
  const parts = [];
  for (const d of list) {
    const valueId = tagged[String(d.id)];
    if (valueId == null) continue;
    const value = (d.values ?? []).find(v => v.id === valueId);
    parts.push(`${d.name}: ${value ? value.name : `#${valueId}`}`);
  }
  for (const [key, valueId] of Object.entries(tagged)) if (!known.has(key)) parts.push(`#${key}: #${valueId}`);
  return parts.join(' · ');
}

// A dimension's values as a tree, in order: each { ...value, depth } under its parent, parents before children, siblings by name.
// A value whose parent is not in the list (or that a loop would hide) is drawn at the top, so none is ever lost.
export function gaValueTree(values) {
  const list = Array.isArray(values) ? values : [];
  const ids = new Set(list.map(v => v.id));
  const byParent = new Map();
  for (const v of list) {
    const parent = v.parent_id != null && ids.has(v.parent_id) && v.parent_id !== v.id ? v.parent_id : null;
    if (!byParent.has(parent)) byParent.set(parent, []);
    byParent.get(parent).push(v);
  }
  for (const children of byParent.values()) children.sort((a, b) => String(a.name).localeCompare(String(b.name)) || a.id - b.id);
  const out = [];
  const seen = new Set();
  const walk = (parent, depth) => {
    for (const v of byParent.get(parent) ?? []) {
      if (seen.has(v.id)) continue;
      seen.add(v.id);
      out.push({ ...v, depth });
      walk(v.id, depth + 1);
    }
  };
  walk(null, 0);
  for (const v of list) if (!seen.has(v.id)) { seen.add(v.id); out.push({ ...v, depth: 0 }); }
  return out;
}

// ── The ledger master (master design row B1) ─────────────────────────────────────────────────────────────────────

// How a party is registered under GST. `gstin` says whether such a party holds one: 'yes' (a GSTIN is expected; none is a warning)
// or 'no' (a GSTIN beside it is refused: an unregistered person has none).
export const GA_GST_REGISTRATIONS = frozenList([
  { key: 'regular', label: 'Regular', gstin: 'yes' },
  { key: 'composition', label: 'Composition', gstin: 'yes' },
  { key: 'sez', label: 'SEZ unit or developer', gstin: 'yes' },
  { key: 'deemed_export', label: 'Deemed export', gstin: 'yes' },
  { key: 'unregistered', label: 'Unregistered', gstin: 'no' },
  { key: 'consumer', label: 'Consumer', gstin: 'no' },
  { key: 'overseas', label: 'Overseas', gstin: 'no' },
]);
export const GA_GST_REGISTRATION_KEYS = Object.freeze(keysOf(GA_GST_REGISTRATIONS));
export const gaGstRegistrationLabel = key => labelOf(GA_GST_REGISTRATIONS, key);
export const gaRegistrationHoldsGstin = key => GA_GST_REGISTRATIONS.find(r => r.key === key)?.gstin !== 'no';

export const GA_MSME_CATEGORIES = frozenList([
  { key: 'micro', label: 'Micro' },
  { key: 'small', label: 'Small' },
  { key: 'medium', label: 'Medium' },
]);
export const GA_MSME_KEYS = Object.freeze(keysOf(GA_MSME_CATEGORIES));
export const gaMsmeLabel = key => labelOf(GA_MSME_CATEGORIES, key);

// An Udyam registration number, by its SHAPE only (UDYAM-<state's two letters>-<two digits>-<seven digits>, as the certificate prints
// it): whether the number is registered is the Udyam portal's to say, and nothing here asks it. Spaces are dropped and it is kept in
// capitals.
export const GA_UDYAM_SHAPE = /^UDYAM-[A-Z]{2}-[0-9]{2}-[0-9]{7}$/;
export const gaUdyamText = value => (typeof value === 'string' ? value.replace(/\s+/g, '').toUpperCase() : '');
export function gaUdyamProblem(value) {
  const text = gaUdyamText(value);
  if (!text) return 'An Udyam registration number reads like UDYAM-PB-03-0012345.';
  return GA_UDYAM_SHAPE.test(text) ? null
    : `${text} isn't an Udyam registration number: it is UDYAM-, the state's two letters, two digits and seven digits, like UDYAM-PB-03-0012345.`;
}

export const GA_CASH_FLOW_CLASSES = frozenList([
  { key: 'operating', label: 'Operating' },
  { key: 'investing', label: 'Investing' },
  { key: 'financing', label: 'Financing' },
]);
export const GA_CASH_FLOW_KEYS = Object.freeze(keysOf(GA_CASH_FLOW_CLASSES));
export const gaCashFlowLabel = key => labelOf(GA_CASH_FLOW_CLASSES, key);

// The tax roles a ledger may play (ga_ledgers.tax_role): which ledger the tax forms of the other slices post GST, TDS and TCS to.
export const GA_TAX_ROLES = frozenList([
  { key: 'output_cgst', label: 'Output CGST' },
  { key: 'output_sgst', label: 'Output SGST' },
  { key: 'output_igst', label: 'Output IGST' },
  { key: 'output_cess', label: 'Output cess' },
  { key: 'input_cgst', label: 'Input CGST' },
  { key: 'input_sgst', label: 'Input SGST' },
  { key: 'input_igst', label: 'Input IGST' },
  { key: 'input_cess', label: 'Input cess' },
  { key: 'rcm_payable', label: 'GST payable under reverse charge' },
  { key: 'tds_payable', label: 'TDS payable' },
  { key: 'tds_receivable', label: 'TDS receivable' },
  { key: 'tcs_payable', label: 'TCS payable' },
  { key: 'tcs_receivable', label: 'TCS receivable' },
]);
export const GA_TAX_ROLE_KEYS = Object.freeze(keysOf(GA_TAX_ROLES));
export const gaTaxRoleLabel = key => labelOf(GA_TAX_ROLES, key);

// What a form can read off a GSTIN as it is typed, by its SHAPE (the server checks the check character too, ga-tax-in.js): its PAN
// (characters 3 to 12) and its state code (the first two), or null while it is not a GSTIN's shape. The form fills a blank PAN and
// state with them, as the server would.
const GSTIN_SHAPE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const gaGstinText = value => (typeof value === 'string' ? value.trim().toUpperCase() : '');
export const gaGstinShapeOk = value => GSTIN_SHAPE.test(gaGstinText(value));
export const gaPanOfGstinText = value => (gaGstinShapeOk(value) ? gaGstinText(value).slice(2, 12) : null);
export const gaStateOfGstinText = value => (gaGstinShapeOk(value) ? gaGstinText(value).slice(0, 2) : null);

// The master's warnings, as the form shows them (never a refusal): a party registered under GST with no GSTIN; an MSME category with no
// Udyam number, or a number with no category.
export function gaMasterWarnings(form, { isParty = false } = {}) {
  const out = [];
  const registration = String(form?.gst_registration ?? '');
  if (isParty && String(form?.gstin ?? '').trim() === '' && (registration === '' || gaRegistrationHoldsGstin(registration))) {
    out.push(registration === '' ? 'No GSTIN: say how the party is registered (unregistered, a consumer, overseas…) if it has none.'
      : `${gaGstRegistrationLabel(registration)} registrations hold a GSTIN, and this party has none yet.`);
  }
  const udyam = String(form?.udyam_no ?? '').trim();
  if (form?.msme_category && !udyam) out.push('An MSME category without its Udyam registration number: add the number from the certificate.');
  if (udyam && !form?.msme_category) out.push('An Udyam number without its category: say whether the party is micro, small or medium.');
  return out;
}

// A TDS rule key, as ga_tax_rules.rule_key spells them (IN.TDS.393.RENT): capitals, digits, dots, dashes and underscores.
export const GA_RULE_KEY_SHAPE = /^[A-Z0-9][A-Z0-9._-]{0,99}$/;

// Tags on a ledger: free words for finding and grouping ('Packaging', 'Fluence group'). A list, or words separated by commas;
// each trimmed, every run of spaces one space, the first spelling of each kept (capitals make no difference), in the order typed.
export const GA_TAG_MAX = 40;
export const GA_TAGS_MAX = 20;
export function gaTagsOf(value) {
  if (value == null || value === '') return { tags: [], problem: null };
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : null;
  if (raw == null) return { tags: [], problem: 'Tags are a list of words, or words separated by commas.' };
  const seen = new Set();
  const tags = [];
  for (const item of raw) {
    if (typeof item !== 'string') return { tags: [], problem: 'A tag is a word or two of text.' };
    const tag = item.replace(/\s+/g, ' ').trim();
    if (!tag) continue;
    if (/[\u0000-\u001f\u007f]/.test(tag)) return { tags: [], problem: "A tag has a character that can't be used." };
    if (tag.length > GA_TAG_MAX) return { tags: [], problem: `A tag is ${GA_TAG_MAX} characters at most, and "${tag.slice(0, 24)}…" is longer.` };
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  if (tags.length > GA_TAGS_MAX) return { tags: [], problem: `A ledger takes ${GA_TAGS_MAX} tags at most.` };
  return { tags, problem: null };
}
export const gaTagsText = tags => (Array.isArray(tags) ? tags.join(', ') : '');

// Credit days, as typed: blank is none, otherwise a whole number of days from 0 to ten years.
export const GA_CREDIT_DAYS_MAX = 3650;
export function gaCreditDaysOf(text) {
  const typed = String(text ?? '').trim();
  if (typed === '') return { days: null, problem: null };
  if (!/^[0-9]{1,4}$/.test(typed) || Number(typed) > GA_CREDIT_DAYS_MAX) {
    return { days: null, problem: `Credit days are a whole number of days, 0 to ${GA_CREDIT_DAYS_MAX}.` };
  }
  return { days: Number(typed), problem: null };
}

// The master section of the ledger form: every field as the form holds it (text as text, nothing as empty), from the master as
// GET /general-accounting/ledgers/:id/master answers it (null for a new ledger).
export const GA_MASTER_FIELDS = Object.freeze(['gstin', 'pan', 'state_code', 'gst_registration', 'msme_category', 'udyam_no', 'tds_rule_key',
  'credit_days', 'credit_limit_paise', 'tags', 'default_dims', 'report_line', 'cash_flow_class', 'tax_role']);
const textOf = value => (value == null ? '' : String(value));
export function gaMasterFormOf(master) {
  return {
    gstin: textOf(master?.gstin), pan: textOf(master?.pan), state_code: textOf(master?.state_code),
    gst_registration: textOf(master?.gst_registration), msme_category: textOf(master?.msme_category), udyam_no: textOf(master?.udyam_no),
    tds_rule_key: textOf(master?.tds_rule_key),
    credit_days: master?.credit_days == null ? '' : String(master.credit_days),
    credit_limit: master?.credit_limit_paise == null ? '' : gaFormatINR(master.credit_limit_paise).replace(/^₹/, ''),
    tags: gaTagsText(master?.tags), default_dims: gaDimsForApi(master?.default_dims),
    report_line: textOf(master?.report_line), cash_flow_class: textOf(master?.cash_flow_class), tax_role: textOf(master?.tax_role),
  };
}

// The body the master section adds to a ledger's save: { body, problem }. Each field as the server takes it (blank text is null; credit
// days and the limit read from their text; tags a list; the default dimensions an object). With `before` (the form as it opened) only
// the fields that CHANGED are sent, so a field someone else changed meanwhile is never undone and a form sent back unchanged sends
// nothing; with no `before` (a new ledger) only the fields that say something are sent. A field that cannot be read is the problem,
// and nothing is sent.
export function gaMasterBody(form, before = null) {
  const out = {};
  const text = value => { const t = String(value ?? '').trim(); return t === '' ? null : t; };
  const days = gaCreditDaysOf(form.credit_days);
  if (days.problem) return { body: {}, problem: days.problem, field: 'credit_days' };
  let limit = null;
  if (String(form.credit_limit ?? '').trim() !== '') {
    try { limit = gaToPaiseTyped(form.credit_limit); } catch (e) { return { body: {}, problem: e.message, field: 'credit_limit_paise' }; }
  }
  const tags = gaTagsOf(form.tags);
  if (tags.problem) return { body: {}, problem: tags.problem, field: 'tags' };
  const now = {
    gstin: text(form.gstin)?.toUpperCase() ?? null, pan: text(form.pan)?.toUpperCase() ?? null, state_code: text(form.state_code),
    gst_registration: text(form.gst_registration), msme_category: text(form.msme_category),
    udyam_no: text(form.udyam_no) == null ? null : gaUdyamText(form.udyam_no), tds_rule_key: text(form.tds_rule_key)?.toUpperCase() ?? null,
    credit_days: days.days, credit_limit_paise: limit, tags: tags.tags, default_dims: gaDimsForApi(form.default_dims),
    report_line: text(form.report_line), cash_flow_class: text(form.cash_flow_class), tax_role: text(form.tax_role),
  };
  if (before == null) {
    for (const [key, value] of Object.entries(now)) {
      const empty = value == null || (Array.isArray(value) && value.length === 0) || (key === 'default_dims' && Object.keys(value).length === 0);
      if (!empty) out[key] = value;
    }
    return { body: out, problem: null };
  }
  const then = gaMasterBody(before, null);
  const was = { ...Object.fromEntries(Object.keys(now).map(key => [key, key === 'tags' ? [] : key === 'default_dims' ? {} : null])), ...then.body };
  for (const [key, value] of Object.entries(now)) {
    const same = key === 'default_dims' ? gaDimsKey(value) === gaDimsKey(was[key])
      : key === 'tags' ? JSON.stringify(value) === JSON.stringify(was[key]) : value === was[key];
    if (!same) out[key] = value;
  }
  return { body: out, problem: null };
}

// ── The voucher form (master design §8 item 4) ───────────────────────────────────────────────────────────────────

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
// A day with its weekday, the way the voucher form heads its date: 'Wednesday, 20 Jan 2027'. A day that is none is a dash.
export function gaDayWithWeekday(day) {
  if (!gaIsValidDate(day)) return '—';
  const [y, m, d] = day.split('-').map(Number);
  return `${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}, ${pad2(d)} ${MONTH_NAMES[m - 1]} ${y}`;
}

// A ledger's balance the way the voucher form shows it as the ledger is picked (Tally's "Cur Bal"): '₹1,23,456.00 Dr', '₹500.00 Cr',
// and 'Nil' for none.
export const gaBalanceText = paise => (Number.isSafeInteger(paise) && paise !== 0 ? gaFormatINR(paise, { drcr: true }) : 'Nil');

// The voucher body's lines with each line's dimensions: `body` is what voucher.js gaDraftBody made of the form (its lines are the form's
// lines that are not blank, in order: gaSentRows), and `formLines` the form's own lines, each with its `dims`. PURE.
export function gaBodyWithDims(body, formLines, sentRows) {
  if (!body || !Array.isArray(body.lines)) return body;
  return { ...body, lines: body.lines.map((line, i) => ({ ...line, dims: gaDimsForApi(formLines?.[sentRows?.[i]]?.dims) })) };
}

// ── Memorandum, optional and auto-reversing vouchers (master design rows B26–28, B59) ───────────────────────────────

export const GA_ENTRY_CLASSES = frozenList([
  { key: 'regular', label: 'Regular', note: 'goes into the books the normal way' },
  { key: 'memo', label: 'Memorandum', note: 'a note in voucher form: never goes into the books unless converted' },
  { key: 'optional', label: 'Optional', note: 'kept out of the books until it is made regular' },
]);
export const GA_ENTRY_CLASS_KEYS = Object.freeze(keysOf(GA_ENTRY_CLASSES));
export const gaEntryClassLabel = key => labelOf(GA_ENTRY_CLASSES, key) || 'Regular';

// ── Recurring entries (master design row B31) ───────────────────────────────────────────────────────────────────

export const GA_RECURRING_TYPES = Object.freeze(['journal', 'receipt', 'payment', 'contra']);
export const GA_FREQUENCIES = frozenList([
  { key: 'monthly', label: 'Every month', months: 1 },
  { key: 'quarterly', label: 'Every quarter', months: 3 },
  { key: 'yearly', label: 'Every year', months: 12 },
]);
export const GA_FREQUENCY_KEYS = Object.freeze(keysOf(GA_FREQUENCIES));
export const gaFrequencyLabel = key => labelOf(GA_FREQUENCIES, key);
export const GA_RUN_MODES = frozenList([
  { key: 'draft', label: 'Make a draft', note: 'each run leaves a draft for someone to check and submit' },
  { key: 'submit', label: 'Submit it', note: "each run submits its voucher: it posts or waits for an Approver, as the book's approval rules say" },
]);

const ymdOf = date => date.split('-').map(Number);
// The number of days in a month (month 1 to 12).
export const gaDaysInMonth = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();
// The day after a date, across months and years.
export function gaDayAfter(date) {
  const [y, m, d] = ymdOf(date);
  const t = new Date(Date.UTC(y, m - 1, d + 1));
  return `${String(t.getUTCFullYear()).padStart(4, '0')}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`;
}
// The day a schedule falls on in a month: its day of the month, or the month's last day when the month is shorter (31 is the last day).
export const gaScheduleDay = (year, month, dayOfMonth) => `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(Math.min(dayOfMonth, gaDaysInMonth(year, month)))}`;

// The days a schedule falls on, in order: from the month of start_on, stepping by the frequency, on the day of the month; never
// before start_on, never after end_on (when there is one) or `upTo`, and only those on or after `from`; `max` of them at most.
// A schedule that cannot be read has no days.
export function gaScheduleDates({ frequency, day_of_month, start_on, end_on = null } = {}, { from = null, upTo = null, max = 36 } = {}) {
  const step = GA_FREQUENCIES.find(f => f.key === frequency)?.months;
  if (!step || !Number.isInteger(day_of_month) || day_of_month < 1 || day_of_month > 31 || !gaIsValidDate(start_on)) return [];
  if (end_on != null && !gaIsValidDate(end_on)) return [];
  const [sy, sm] = ymdOf(start_on);
  const out = [];
  for (let i = 0; out.length < max && i < 1200; i += 1) {
    const index = sm - 1 + i * step;
    const day = gaScheduleDay(sy + Math.floor(index / 12), (index % 12) + 1, day_of_month);
    if (day < start_on) continue;
    if ((end_on && day > end_on) || (upTo && day > upTo)) break;
    if (from && day < from) continue;
    out.push(day);
  }
  return out;
}
export const gaFirstRunOn = schedule => gaScheduleDates(schedule, { max: 1 })[0] ?? null;
export const gaNextRunAfter = (schedule, date) => (gaIsValidDate(date) ? gaScheduleDates(schedule, { from: gaDayAfter(date), max: 1 })[0] ?? null : null);

// The first day of a schedule in a period after the one a run fell in: on or after the 1st of the month `step` months after the run's
// month (and never before start_on). When a schedule is changed after it has run (a new day of the month, say), its next run is in the
// next period, never a second one in the period it has already run in. For a schedule left as it was it is gaNextRunAfter's day.
export function gaNextPeriodRun(schedule, lastRunOn) {
  const step = GA_FREQUENCIES.find(f => f.key === schedule?.frequency)?.months;
  if (!step || !gaIsValidDate(lastRunOn)) return null;
  const [y, m] = ymdOf(lastRunOn);
  const index = m - 1 + step;
  const from = `${String(y + Math.floor(index / 12)).padStart(4, '0')}-${pad2((index % 12) + 1)}-01`;
  return gaScheduleDates(schedule, { from, max: 1 })[0] ?? null;
}

// A template's narration or reference for one run: {month} is the run's month ('Jan 2027'), {date} its day ('01 Jan 2027') and
// {year} its calendar year. Nothing else changes.
export function gaRunText(text, runOn) {
  if (typeof text !== 'string' || !gaIsValidDate(runOn)) return text ?? null;
  const [y, m, d] = ymdOf(runOn);
  return text.replace(/\{month\}/g, `${MONTH_NAMES[m - 1]} ${y}`).replace(/\{date\}/g, `${pad2(d)} ${MONTH_NAMES[m - 1]} ${y}`)
    .replace(/\{year\}/g, String(y));
}

// ── Budgets (master design rows A, B58) ─────────────────────────────────────────────────────────────────────────

export const GA_BUDGET_STATUSES = frozenList([
  { key: 'draft', label: 'Draft', tone: 'neutral' },
  { key: 'submitted', label: 'Submitted', tone: 'info' },
  { key: 'approved', label: 'Approved', tone: 'good' },
  { key: 'archived', label: 'Archived', tone: 'muted' },
]);
export const gaBudgetStatusOf = key => GA_BUDGET_STATUSES.find(s => s.key === key) ?? GA_BUDGET_STATUSES[0];

// The moves of a budget, the ONE table (the server refuses any other): submit a draft; approve a submitted one, or send it back to
// draft with a reason; archive any that is not archived (an approved budget is archived by an Approver, the rest by whoever keeps
// budgets).
export const GA_BUDGET_MOVES = Object.freeze({
  submit: Object.freeze({ from: Object.freeze(['draft']), to: 'submitted', label: 'Submit for approval' }),
  approve: Object.freeze({ from: Object.freeze(['submitted']), to: 'approved', label: 'Approve' }),
  reject: Object.freeze({ from: Object.freeze(['submitted']), to: 'draft', label: 'Send back', reason: true }),
  archive: Object.freeze({ from: Object.freeze(['draft', 'submitted', 'approved']), to: 'archived', label: 'Archive' }),
});
export function gaBudgetMove(status, action) {
  const move = has(GA_BUDGET_MOVES, action) ? GA_BUDGET_MOVES[action] : null;
  if (!move) return { ok: false, to: null, reason: false };
  return { ok: move.from.includes(status), to: move.to, reason: move.reason === true };
}

// The twelve months of a budget year, April first: [{ month_no, label, start_date, end_date }]. A year that is not one has none.
export function gaBudgetMonths(yearLabel) {
  try { return gaMonthsOfFy(yearLabel); } catch { return []; }
}
// The month of a budget year a day falls in (1 = April), or null for a day outside the year.
export function gaMonthNoOf(yearLabel, day) {
  if (!gaIsValidDate(day)) return null;
  return gaBudgetMonths(yearLabel).find(m => m.start_date <= day && day <= m.end_date)?.month_no ?? null;
}

// A budget row: one ledger or one group, one set of dimensions, and twelve months of whole paise (index 0 is April).
export const gaBudgetRowKey = row => `${row.ledger_id != null ? `l${row.ledger_id}` : `g${row.group_id}`}|${gaDimsKey(row.dims)}`;

// The table's lines (one month each, ga_budget_lines as the API says them: amount_paise) as rows, in the order each row first appears.
export function gaBudgetRowsOf(lines) {
  const rows = new Map();
  for (const line of Array.isArray(lines) ? lines : []) {
    const row = { ledger_id: line.ledger_id ?? null, group_id: line.group_id ?? null, dims: gaDimsForApi(line.dims), months: Array(12).fill(0) };
    const key = gaBudgetRowKey(row);
    if (!rows.has(key)) rows.set(key, row);
    if (Number.isInteger(line.month_no) && line.month_no >= 1 && line.month_no <= 12 && Number.isSafeInteger(line.amount_paise)) {
      rows.get(key).months[line.month_no - 1] += line.amount_paise;
    }
  }
  return [...rows.values()];
}
export const gaRowTotal = row => (row?.months ?? []).reduce((sum, p) => sum + (Number.isSafeInteger(p) ? p : 0), 0);

// A year's amount spread over twelve months as evenly as whole paise allow: the paise left over go to the first months, so the
// twelve add up to the year exactly.
export function gaSpreadEvenly(totalPaise, count = 12) {
  if (!Number.isSafeInteger(totalPaise) || totalPaise < 0 || totalPaise >= GA_MAX_PAISE) return Array(count).fill(0);
  const base = Math.floor(totalPaise / count);
  let left = totalPaise - base * count;
  return Array.from({ length: count }, () => { const extra = left > 0 ? 1 : 0; left -= extra; return base + extra; });
}

// The periods budget against actual is read over, and the months (1 = April) each takes for a chosen month: the month itself, its
// quarter (April–June is the first), the year to date (April to the month), or the whole year.
export const GA_BVA_PERIODS = frozenList([
  { key: 'month', label: 'Month' },
  { key: 'quarter', label: 'Quarter' },
  { key: 'ytd', label: 'Year to date' },
  { key: 'year', label: 'Full year' },
]);
export function gaPeriodMonths(kind, monthNo) {
  const m = Number.isInteger(monthNo) && monthNo >= 1 && monthNo <= 12 ? monthNo : 12;
  if (kind === 'month') return [m];
  if (kind === 'quarter') { const first = Math.floor((m - 1) / 3) * 3 + 1; return [first, first + 1, first + 2]; }
  if (kind === 'ytd') return Array.from({ length: m }, (_, i) => i + 1);
  return Array.from({ length: 12 }, (_, i) => i + 1);
}

// The figures of one row of budget against actual over `months`: its budget and actual (both in the row's own direction: spending
// for an expense or an asset, earning for income or a liability), the variance (actual less budget), the variance as a percentage of
// the budget (one decimal, none when nothing was budgeted), and whether it is favourable or adverse: spending above the budget is
// adverse, and so is income below it.
export function gaBvaFigures(row, months) {
  const sum = list => months.reduce((total, m) => total + (Number.isSafeInteger(list?.[m - 1]) ? list[m - 1] : 0), 0);
  const budget = sum(row?.budget);
  const actual = sum(row?.actual);
  const variance = actual - budget;
  const pct = budget === 0 ? null : Math.round((variance * 1000) / budget) / 10;
  const spending = row?.nature === 'expense' || row?.nature === 'asset';
  const tone = variance === 0 ? 'neutral' : (variance > 0) === spending ? 'adverse' : 'favourable';
  return { budget_paise: budget, actual_paise: actual, variance_paise: variance, variance_pct: pct, tone };
}

// The totals of budget against actual, one per nature (an expense and an income cannot be added together), in the natures' order.
export function gaBvaTotals(rows, months) {
  const out = [];
  for (const nature of GA_NATURE_KEYS) {
    const mine = (Array.isArray(rows) ? rows : []).filter(r => r.nature === nature);
    if (!mine.length) continue;
    const budget = Array(12).fill(0);
    const actual = Array(12).fill(0);
    for (const r of mine) for (let i = 0; i < 12; i += 1) { budget[i] += r.budget?.[i] ?? 0; actual[i] += r.actual?.[i] ?? 0; }
    out.push({ nature, label: `${gaNatureLabel(nature)} total`, rows: mine.length, ...gaBvaFigures({ nature, budget, actual }, months) });
  }
  return out;
}

// A variance percentage on screen: '+12.5%', '-3.0%', and a dash when nothing was budgeted.
export const gaPctText = pct => (typeof pct === 'number' && Number.isFinite(pct) ? `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%` : '—');

// The percentage uplift a copy of last year's actuals may add (or, below zero, take off): a whole number from -90 to +500.
export const GA_UPLIFT_MIN = -90;
export const GA_UPLIFT_MAX = 500;
// An amount raised by a whole-number percentage, to the nearest paisa, half away from zero; exact in integers.
// The amount is split into hundreds of paise and the paise left over, so no product passes what a double holds exactly.
export function gaUplift(paise, pct) {
  if (!Number.isSafeInteger(paise) || !Number.isInteger(pct)) return paise;
  const factor = 100 + pct;
  const sign = paise < 0 ? -1 : 1;
  const abs = Math.abs(paise);
  const hundreds = Math.floor(abs / 100);
  const rest = abs - hundreds * 100;
  return sign * (hundreds * factor + Math.floor((rest * factor + 50) / 100)) + 0;
}
