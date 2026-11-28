// General Accounting — Core (S8, master design rows B4, B23, C1): what the numbering series, the year-end close, the feature switches
// and the consolidated view decide without drawing anything or asking the database. The ONE definition: the server's modules
// (ga-numbering.js, ga-features.js, ga-yearend.js, ga-consolidation.js) import this file by relative path and refuse exactly what the
// screens (components/general-accounting/core/*) say they will refuse, as they type.
//
// Pure ESM, no React, no DOM, no imports: the server tests import it by relative path and the browser bundles it as written.
// Own-property checks are Object.prototype.hasOwnProperty.call, never Object.hasOwn (the ERP's browser baseline).

const has = (object, key) => object != null && Object.prototype.hasOwnProperty.call(object, key);
const isText = value => typeof value === 'string';

// ── Feature switches (Tally's F11, per book) ─────────────────────────────────────────────────────────────────────────
//
// A feature a book does not use is switched off, and the screens that serve it step aside; nothing recorded is ever deleted by a
// switch. Every feature General Accounting has in this build is ON until a book switches it off; multi-currency comes in a later
// build (W2), so it is off and cannot be switched on yet. ga_books.features keeps only what a person set; gaFeaturesOf lays it over
// these defaults, so a feature added later starts at its default in every book.
const F = (key, label, about, on, extra = {}) => Object.freeze({ key, label, about, default: on, locked: false, wave: 'W1', ...extra });
export const GA_FEATURES = Object.freeze([
  F('gst', 'GST', 'GST on sales and purchase vouchers, the tax codes and rates, GST returns data, e-invoice and e-way bill files.', true),
  F('tds', 'TDS', 'Tax deducted at source on bills and payments: sections, thresholds, the TDS register, challans and the quarterly return data.', true),
  F('tcs', 'TCS', 'Tax collected at source on sales, and its register.', true),
  F('bill_wise', 'Bill-wise details', 'Bills receivable and payable: New Ref, Agst Ref, Advance and On Account, ageing, overdue lists and party statements.', true),
  F('dimensions', 'Dimensions', 'Departments, branches, projects, sites, product lines and cost centres on voucher lines.', true),
  F('budgets', 'Budgets', 'Budgets by ledger or group, month and dimension, and budget against actual.', true),
  F('cheques', 'Cheques', 'The cheque register, cheque printing and post-dated cheques.', true),
  F('assets', 'Fixed assets', 'The asset register, depreciation (book and income-tax block) and disposals.', true),
  F('documents_inbox', 'Document inbox', 'Upload bills, receipts and statements, read them on this computer and turn them into drafts.', true),
  F('integrations', 'ERP postings', 'Sales, purchases, stock, production and payroll from the ERP, posted into the books by rule.', true),
  F('multi_currency', 'Multi-currency', 'Foreign-currency vouchers with exchange gain and loss.', false, { locked: true, wave: 'W2' }),
]);
export const GA_FEATURE_KEYS = Object.freeze(GA_FEATURES.map(f => f.key));
export const gaFeatureOf = key => GA_FEATURES.find(f => f.key === key) ?? null;

// A book's switches, every key present: what was set (a true or false, for a feature that can be switched), else the default. A
// locked feature is always its default, whatever was stored. PURE.
export function gaFeaturesOf(stored) {
  const kept = stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  const out = {};
  for (const f of GA_FEATURES) out[f.key] = !f.locked && typeof kept[f.key] === 'boolean' ? kept[f.key] : f.default;
  return out;
}

// What a change of switches does: the keys whose value moves, each { key, label, from, to }. `before` and `after` are full maps
// (gaFeaturesOf's). PURE.
export const gaFeatureChanges = (before, after) => GA_FEATURES
  .filter(f => Boolean(before?.[f.key]) !== Boolean(after?.[f.key]))
  .map(f => ({ key: f.key, label: f.label, from: Boolean(before?.[f.key]), to: Boolean(after?.[f.key]) }));

// ── Numbering series (Setup › Numbering) ─────────────────────────────────────────────────────────────────────────────

// The voucher types a series may be set for, in the order the screen lists them. The Opening voucher keeps the default series.
export const GA_SERIES_TYPES = Object.freeze(['sales', 'purchase', 'receipt', 'payment', 'contra', 'journal', 'credit_note', 'debit_note']);
export const GA_SERIES_TYPE_LABELS = Object.freeze({
  sales: 'Sales', purchase: 'Purchase', receipt: 'Receipt', payment: 'Payment', contra: 'Contra', journal: 'Journal',
  credit_note: 'Credit Note', debit_note: 'Debit Note', opening: 'Opening',
});
export const gaSeriesTypeLabel = type => (has(GA_SERIES_TYPE_LABELS, type) ? GA_SERIES_TYPE_LABELS[type] : String(type ?? ''));

// GST documents: their numbers are the tax invoice's and the note's own, and the law sets their shape. CGST Rules, 2017, rule 46(b)
// (a tax invoice) and rule 53(1A)(c) (a credit or debit note) ask for "a consecutive serial number not exceeding sixteen characters …
// unique for a financial year", in one or more series, of letters, numerals, the hyphen "-" and the slash "/". Read on the CBIC tax
// information portal, the official text, on 2026-11-20.
export const GA_GST_DOC_TYPES = Object.freeze(['sales', 'credit_note', 'debit_note']);
export const GA_GST_NUMBER_MAX = 16;
export const GA_GST_NUMBER_RULE = Object.freeze({
  title: 'CGST Rules, 2017 — rule 46(b) (tax invoice) and rule 53(1A)(c) (credit and debit notes)',
  says: 'A GST document number is at most 16 characters — letters, numerals, "-" and "/" — and unique in the financial year.',
  quote: 'a consecutive serial number not exceeding sixteen characters … unique for a financial year',
  sources: Object.freeze([
    'https://taxinformation.cbic.gov.in/content/html/tax_repository/gst/rules/cgst_rules/active/chapter6/rule46_v1.00.html',
    'https://taxinformation.cbic.gov.in/content/html/tax_repository/gst/rules/cgst_rules/active/chapter6/rule53_v1.00.html',
  ]),
  source_kind: 'official',
  last_verified_on: '2026-11-20',
  confidence: 'verified',
});
// The e-invoice portal's document-number shape (no leading 0, "/" or "-") is not verified from an official page in this build: a
// warning only, marked for professional confirmation.
export const GA_EINVOICE_START_NOTE = 'An e-invoice (IRP) document number is understood not to start with 0, "/" or "-". Confirm with your CA before e-invoicing.';

export const GA_SERIES_RESTARTS = Object.freeze([
  Object.freeze({ key: 'yearly', label: 'Every 1 April', about: 'A series of this year only: next year has its own (carried forward at the year-end).' }),
  Object.freeze({ key: 'never', label: 'Never', about: 'The count carries on into the years after, until a later year sets a series of its own.' }),
]);
export const GA_SERIES_TEXT_MAX = 20;
export const GA_SERIES_WIDTH_MIN = 1;
export const GA_SERIES_WIDTH_MAX = 9;
export const GA_SERIES_START_MAX = 999999999;
const GST_TEXT = /^[A-Za-z0-9/-]*$/;
// A number a GST invoice or note may carry (CGST Rules r.46(b), r.53(1A)(c)): 16 characters at most, of letters, numerals, "-" and "/".
// Posting checks the number it mints (ga-numbering.js gaCheckGstNumber); the Tally import checks the number an invoice keeps.
export const gaGstNumberOk = number => typeof number === 'string' && number.length > 0 && number.length <= GA_GST_NUMBER_MAX && GST_TEXT.test(number);
const ANY_TEXT = /^[A-Za-z0-9/._-]*$/;
const INDIAN = new Intl.NumberFormat('en-IN');

export const gaIsGstDoc = type => GA_GST_DOC_TYPES.includes(type);

// A number of a series: the prefix, the counter zero-padded to the width, the suffix. PURE.
export function gaSeriesNumber({ prefix = '', suffix = '', width = 4 } = {}, n = 1) {
  const w = Number.isInteger(width) && width > 0 ? width : 1;
  return `${prefix}${String(n).padStart(w, '0')}${suffix}`;
}

// The forms a financial year is written in, longest first: 2026-2027, 2026-27, 2026/27, 26-27, 26/27, 2627, 2026. PURE.
export function gaFyForms(label) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(label ?? ''));
  if (!m) return [];
  const from = m[1];
  const to2 = m[2];
  const to4 = String(Number(from) + 1).padStart(4, '0');
  const from2 = from.slice(2);
  return [`${from}-${to4}`, `${from}-${to2}`, `${from}/${to2}`, `${from2}-${to2}`, `${from2}/${to2}`, `${from2}${to2}`, from];
}

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

// Whether a series' text names the financial year, in any of its forms. PURE.
export function gaNamesYear(text, label) {
  const forms = gaFyForms(label);
  return forms.length > 0 && new RegExp(forms.map(escapeRe).join('|')).test(String(text ?? ''));
}

// A series' text moved from one financial year to the next: every form of `fromLabel` replaced by the same form of `toLabel`, the
// longest form first so 26-27 inside 2026-27 is never changed twice. { text, changed }. PURE.
export function gaFySwap(text, fromLabel, toLabel) {
  const from = gaFyForms(fromLabel);
  const to = gaFyForms(toLabel);
  const source = String(text ?? '');
  if (!from.length || from.length !== to.length) return { text: source, changed: false };
  const out = source.replace(new RegExp(from.map(escapeRe).join('|'), 'g'), hit => to[from.indexOf(hit)]);
  return { text: out, changed: out !== source };
}

// A series as it is typed, checked: { series, problems, warnings }. `series` is what would be kept ({ prefix, suffix, width, start_no,
// restart }); `problems` are refusals, each { field, message } (the server throws the first); `warnings` never stop a save, each
// { kind, message }. `type` is the voucher type; `year` is the financial year's label (for the "names the year" warning). PURE.
export function gaSeriesCheck(input, { type, year = null } = {}) {
  const raw = input ?? {};
  const problems = [];
  const warnings = [];
  const gst = gaIsGstDoc(type);
  const textOf = (value, field, what) => {
    if (value == null) return '';
    if (!isText(value)) { problems.push({ field, message: `The ${what} is text.` }); return ''; }
    const t = value.trim();
    if (t.length > GA_SERIES_TEXT_MAX) problems.push({ field, message: `The ${what} is ${t.length} characters: ${GA_SERIES_TEXT_MAX} at most.` });
    if (gst && !GST_TEXT.test(t)) {
      problems.push({ field, message: `A ${gaSeriesTypeLabel(type).toLowerCase()} number is a GST document number: its ${what} takes letters, numerals, "-" and "/" only (CGST Rules, rule ${type === 'sales' ? '46(b)' : '53(1A)(c)'}).` });
    } else if (!gst && !ANY_TEXT.test(t)) {
      problems.push({ field, message: `The ${what} takes letters, numerals and - / . _ only (no spaces).` });
    }
    return t;
  };
  const prefix = textOf(raw.prefix, 'prefix', 'prefix');
  const suffix = textOf(raw.suffix, 'suffix', 'suffix');
  if (!prefix && !suffix) problems.push({ field: 'prefix', message: 'A series needs a prefix or a suffix: a number that is only digits could not be told from another year\'s.' });

  const width = raw.width == null || raw.width === '' ? 4 : Number(raw.width);
  if (!Number.isInteger(width) || width < GA_SERIES_WIDTH_MIN || width > GA_SERIES_WIDTH_MAX) {
    problems.push({ field: 'width', message: `The counter is ${GA_SERIES_WIDTH_MIN} to ${GA_SERIES_WIDTH_MAX} digits wide.` });
  }
  const startNo = raw.start_no == null || raw.start_no === '' ? 1 : Number(raw.start_no);
  if (!Number.isInteger(startNo) || startNo < 1 || startNo > GA_SERIES_START_MAX) {
    problems.push({ field: 'start_no', message: 'The first number is a whole number from 1 to 99,99,99,999.' });
  }
  const restart = raw.restart == null || raw.restart === '' ? 'yearly' : raw.restart;
  if (!GA_SERIES_RESTARTS.some(r => r.key === restart)) problems.push({ field: 'restart', message: 'A series restarts every 1 April, or never.' });

  const series = { prefix, suffix, width, start_no: startNo, restart };
  if (!problems.length) {
    const first = gaSeriesNumber(series, startNo);
    if (gst && first.length > GA_GST_NUMBER_MAX) {
      problems.push({ field: 'prefix', message: `The first number, ${first}, is ${first.length} characters. A GST document number is ${GA_GST_NUMBER_MAX} at most (CGST Rules, rule ${type === 'sales' ? '46(b)' : '53(1A)(c)'}): shorten the prefix or suffix, or the width.` });
    } else if (gst) {
      const room = Math.min(GA_GST_NUMBER_MAX - prefix.length - suffix.length, 15);
      warnings.push({ kind: 'room', message: `Room for numbers up to ${INDIAN.format(10 ** room - 1)} before a number would pass ${GA_GST_NUMBER_MAX} characters.` });
      if (/^[0/-]/.test(first)) warnings.push({ kind: 'einvoice', message: GA_EINVOICE_START_NOTE });
    }
    if (restart === 'yearly' && year && !gaNamesYear(`${prefix} ${suffix}`, year)) {
      warnings.push({
        kind: 'no_year',
        message: `This series restarts every 1 April but does not name ${year}. Put the year in it (like DCC/${gaFyForms(year)[3] ?? '26-27'}/), or next year's series will need text of its own: a number is never used twice.`,
      });
    }
  }
  return { series, problems, warnings };
}

// ── Whether two series can ever make the same number ─────────────────────────────────────────────────────────────────
//
// A series makes the numbers  prefix · digits · suffix  (the counter is one or more digits; its width only pads it). Two series clash
// when one number could be made by both, comparing capitals and small letters alike (the GST portal reads "dcc/1" and "DCC/1" as one
// number). Each series is a small automaton (prefix letters, a run of digits, suffix letters), and two clash when their product can
// reach both ends at once: a breadth-first walk of at most (|prefix| + |suffix| + 3)² states. A quick look at the two prefixes and the
// two suffixes settles most pairs without the walk. PURE.
function gaSeriesNfa({ prefix = '', suffix = '' }) {
  const p = [...String(prefix).toUpperCase()];
  const s = [...String(suffix).toUpperCase()];
  const D0 = p.length;          // the counter's first digit is next
  const D1 = p.length + 1;      // inside the counter: more digits, or the suffix
  const S0 = p.length + 2;      // the suffix's first letter is next
  const ACCEPT = S0 + s.length;
  const digit = c => c >= '0' && c <= '9';
  return {
    start: 0,
    accept: ACCEPT,
    chars: [...p, ...s],
    close: st => (st === D1 ? [D1, S0] : [st]),
    step: (st, c) => {
      if (st < D0) return p[st] === c ? [st + 1] : [];
      if (st === D0 || st === D1) return digit(c) ? [D1] : [];
      const j = st - S0;
      return j < s.length && s[j] === c ? [st + 1] : [];
    },
  };
}

export function gaSeriesClash(a, b) {
  const pa = String(a?.prefix ?? '').toUpperCase();
  const pb = String(b?.prefix ?? '').toUpperCase();
  const sa = String(a?.suffix ?? '').toUpperCase();
  const sb = String(b?.suffix ?? '').toUpperCase();
  const k = Math.min(pa.length, pb.length);
  if (pa.slice(0, k) !== pb.slice(0, k)) return false;
  const j = Math.min(sa.length, sb.length);
  if (j > 0 && sa.slice(sa.length - j) !== sb.slice(sb.length - j)) return false;
  const A = gaSeriesNfa(a);
  const B = gaSeriesNfa(b);
  const alphabet = new Set(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', ...A.chars, ...B.chars]);
  const seen = new Set();
  const queue = [];
  const push = (x, y) => {
    for (const xs of A.close(x)) {
      for (const ys of B.close(y)) {
        const key = `${xs}:${ys}`;
        if (!seen.has(key)) { seen.add(key); queue.push([xs, ys]); }
      }
    }
  };
  push(A.start, B.start);
  for (let i = 0; i < queue.length; i += 1) {
    const [x, y] = queue[i];
    if (x === A.accept && y === B.accept) return true;
    for (const c of alphabet) for (const nx of A.step(x, c)) for (const ny of B.step(y, c)) push(nx, ny);
  }
  return false;
}

// Whether a number belongs to a series, and its counter: the digits between the prefix and the suffix (capitals and small letters
// alike), as a number, or null. PURE.
export function gaSeriesCounter({ prefix = '', suffix = '' }, number) {
  const n = String(number ?? '');
  const p = String(prefix);
  const s = String(suffix);
  if (n.length <= p.length + s.length) return null;
  if (n.slice(0, p.length).toUpperCase() !== p.toUpperCase()) return null;
  if (s && n.slice(n.length - s.length).toUpperCase() !== s.toUpperCase()) return null;
  const digits = n.slice(p.length, n.length - s.length);
  return /^[0-9]+$/.test(digits) ? Number(digits) : null;
}

// ── Year-end close ───────────────────────────────────────────────────────────────────────────────────────────────────

// The tag every closing journal carries (ga_vouchers.source_type): the statements leave these entries out of a year's profit and loss
// (they move the year's result into the Profit & Loss A/c and the capital account; they are not income or expense of the year).
export const GA_YEAREND_SOURCE = 'yearend';
// Each closing journal's key (ga_vouchers.source_key): '<year>:pl:<n>' moves the income and expense ledgers into the Profit & Loss
// A/c, '<year>:capital:<n>' moves the year's result on to the capital ledger the accountant picks.
export const gaYearendKey = (yearLabel, kind, n) => `${yearLabel}:${kind}:${n}`;
export function gaYearendKeyOf(key) {
  const m = /^(\d{4}-\d{2}):(pl|capital):(\d+)$/.exec(String(key ?? ''));
  return m ? { year: m[1], kind: m[2], n: Number(m[3]) } : null;
}
// Ledger lines a closing journal takes before it is split into parts: one line is the Profit & Loss A/c's.
export const GA_CLOSING_LINES_MAX = 199;

// The checklist's tone for a count: nothing to say, or a warning. Warnings never stop the close (no hard blockers).
export const gaCheckTone = count => (count > 0 ? 'amber' : 'good');

// ── Consolidated view ────────────────────────────────────────────────────────────────────────────────────────────────

export const GA_CONSOLIDATION_LABEL = 'Consolidated view — eliminations are manual';
export const GA_CONSOLIDATION_STATEMENTS = Object.freeze([
  Object.freeze({ key: 'tb', label: 'Trial balance' }),
  Object.freeze({ key: 'pl', label: 'Profit & loss' }),
  Object.freeze({ key: 'bs', label: 'Balance sheet' }),
]);

// An adjustment's lines as typed, checked and added up: { lines, debit_paise, credit_paise, problems }. Each line is { book_id,
// ledger_id, debit_paise, credit_paise, narration }, with one side positive. Balanced or refused. PURE.
export function gaAdjustmentCheck(input) {
  const problems = [];
  const list = Array.isArray(input) ? input : [];
  if (!Array.isArray(input)) problems.push({ field: 'lines', message: 'The lines are a list.' });
  if (list.length < 2) problems.push({ field: 'lines', message: 'An adjustment needs at least two lines.' });
  if (list.length > 100) problems.push({ field: 'lines', message: 'An adjustment takes 100 lines at most.' });
  let debits = 0;
  let credits = 0;
  const lines = list.map((raw, i) => {
    const where = `Line ${i + 1}`;
    const id = v => (Number.isInteger(v) && v > 0 ? v : (typeof v === 'string' && /^[0-9]{1,9}$/.test(v) ? Number(v) : null));
    const book = id(raw?.book_id);
    const ledger = id(raw?.ledger_id);
    const dr = raw?.debit_paise == null ? 0 : raw.debit_paise;
    const cr = raw?.credit_paise == null ? 0 : raw.credit_paise;
    if (book == null) problems.push({ field: `lines[${i}].book_id`, message: `${where} needs its book.` });
    if (ledger == null) problems.push({ field: `lines[${i}].ledger_id`, message: `${where} needs a ledger.` });
    const amount = v => Number.isSafeInteger(v) && v >= 0 && v < 1e14;
    if (!amount(dr) || !amount(cr) || (dr > 0) === (cr > 0)) {
      problems.push({ field: `lines[${i}]`, message: `${where} needs a debit or a credit amount, not both and not neither.` });
    } else { debits += dr; credits += cr; }
    const narration = raw?.narration == null ? null : String(raw.narration).trim().slice(0, 500) || null;
    return { book_id: book, ledger_id: ledger, debit_paise: amount(dr) ? dr : 0, credit_paise: amount(cr) ? cr : 0, narration };
  });
  if (!problems.length && debits !== credits) {
    problems.push({ field: 'lines', message: 'The debits and credits of an adjustment must be equal.' });
  }
  return { lines, debit_paise: debits, credit_paise: credits, problems };
}

// Whether an adjustment is shown in a view: its period lies within the view's. PURE.
export const gaAdjustmentInView = (adj, from, to) => Boolean(adj) && (from == null || adj.period_from >= from) && adj.period_to <= to;
