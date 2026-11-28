// General Accounting — Cash and banking, the pure half (design 2026-11-20 §8.5; master design §4 rows A, B2, B13, B14, B43, B44, B59,
// B60, C5). What the Banking screens and server/src/ga-banking*.js decide without a database, a clock or the DOM:
//
//   the page's tabs and their paths                      gaBankingTab, gaBankingPath
//   an account's details                                 gaIfscProblem, gaLast4, gaAccountLabel
//   reading a bank statement                             gaParseCsv, gaFindStatementHeader, gaDetectStatementColumns, gaStatementDate,
//                                                        gaStatementAmount, gaStatementLines, gaSavedMappingOf, gaApplySavedMapping
//   telling a line from its duplicate                    gaNormText, gaLineFingerprintText, gaSha256Hex
//   matching statement lines to book entries             gaRefTokens, gaSuggestMatches, gaMatchProblem
//   the bank reconciliation statement's arithmetic       gaBrsFigures
//   cheques                                              gaChequeValidUntil, gaChequePastValidity, gaChequeNoText, GA_CTS_LAYOUT,
//                                                        gaChequeLayoutOf, gaChequePrintFields
//   counting cash                                        GA_DENOMINATIONS, gaCountTotal
//   the bank's bulk-payment file and the payment advice  GA_PAYMENT_FIELDS, GA_GENERIC_PAYMENT_LAYOUT, gaPaymentLayoutOf,
//                                                        gaPaymentFileText, gaAdviceText, gaWhatsAppLink, gaMailtoLink
//
// Money is WHOLE PAISE (money.js). A statement prints its columns the bank's way: a WITHDRAWAL is money out of our account (the
// statement's debit) and a DEPOSIT is money in (its credit). In our books the bank ledger sees the same money the other way round:
// a deposit is a DEBIT of the bank ledger (a receipt) and a withdrawal a CREDIT (a payment). Every name here says which side it means:
// a statement line has withdrawal_paise / deposit_paise, a book entry debit_paise / credit_paise.
//
// Pure ESM, no React, no DOM: the server tests import this file by relative path and the browser bundles it as written. The relative
// imports are money.js, fy.js and voucher.js (this folder), which import nothing outside the client. Own-property checks are
// Object.prototype.hasOwnProperty.call (the ERP's browser baseline), and nothing uses Array.prototype.at.
import { GA_MAX_PAISE, gaFormatINR, gaFromPaise } from './money.js';
import { gaIsValidDate } from './fy.js';
import { gaAmountWords, gaDateText } from './voucher.js';

const has = (object, key) => object != null && Object.prototype.hasOwnProperty.call(object, key);
const isInt = n => Number.isInteger(n);

// ── The page ──────────────────────────────────────────────────────────────────────────────────────────────────────

// The Banking page's tabs, in order: /general-accounting/banking/<key> (master design §6: banking/*).
export const GA_BANKING_TABS = Object.freeze([
  Object.freeze({ key: 'accounts', label: 'Accounts' }),
  Object.freeze({ key: 'book', label: 'Cash & bank book' }),
  Object.freeze({ key: 'transfers', label: 'Transfers' }),
  Object.freeze({ key: 'statements', label: 'Statements & matching' }),
  Object.freeze({ key: 'reconciliation', label: 'Reconciliation' }),
  Object.freeze({ key: 'cheques', label: 'Cheques' }),
  Object.freeze({ key: 'payments', label: 'Bulk payments' }),
]);

// The tab a path (or, for a link made before the shell routed banking/*, ?tab=) names; anything else is Accounts. Looked up in the
// list, never on an object, so 'constructor' is not a tab.
export function gaBankingTab(pathname, params) {
  const path = String(pathname ?? '').replace(/\/+$/, '');
  const at = path.indexOf('/general-accounting/banking');
  const rest = at >= 0 ? path.slice(at + '/general-accounting/banking'.length) : '';
  const first = rest.split('/').filter(Boolean)[0] ?? null;
  const wanted = first ?? (typeof params?.get === 'function' ? params.get('tab') : null);
  return GA_BANKING_TABS.some(t => t.key === wanted) ? wanted : GA_BANKING_TABS[0].key;
}

// The path of a tab, with an optional query string (a URLSearchParams, an object or text).
export function gaBankingPath(tab, query = '') {
  const text = typeof query === 'string' ? query.replace(/^\?/, '') : new URLSearchParams(query).toString();
  return `/general-accounting/banking/${tab}${text ? `?${text}` : ''}`;
}

// ── Accounts ──────────────────────────────────────────────────────────────────────────────────────────────────────

export const GA_BANK_KINDS = Object.freeze([
  Object.freeze({ key: 'bank', label: 'Bank account' }),
  Object.freeze({ key: 'cash', label: 'Cash' }),
  Object.freeze({ key: 'card', label: 'Card' }),
  Object.freeze({ key: 'wallet', label: 'Wallet' }),
]);
export const gaKindLabel = kind => GA_BANK_KINDS.find(k => k.key === kind)?.label ?? String(kind ?? '—');

// An IFSC: four letters (the bank), a zero, six letters or digits (the branch), as RBI's IFSC is written. null when it is one (or
// blank: an account need not say), else the sentence.
export function gaIfscProblem(value) {
  if (value == null || String(value).trim() === '') return null;
  const text = String(value).trim().toUpperCase();
  return /^[A-Z]{4}0[A-Z0-9]{6}$/.test(text) ? null
    : 'An IFSC is eleven characters: four letters for the bank, a zero, then six letters or digits for the branch (like DEMO0001234).';
}

// The last four digits of what was typed (a whole account number pasted by habit, or '••1234'), or null when it holds fewer than four.
// General Accounting never keeps a whole account number: the screen sends only this.
export function gaLast4(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : null;
}

// How an account is named on screen: its ledger's name, with the last four digits when the name does not already end with them.
export function gaAccountLabel(account) {
  if (!account) return '—';
  const name = account.ledger_name ?? account.name ?? '—';
  const last4 = account.account_last4;
  return last4 && !String(name).includes(last4) ? `${name} ••${last4}` : name;
}

// A person-held float: a cash account with a holder (a supervisor's petty cash, a salesman's collections).
export const gaIsHolderCash = account => account?.kind === 'cash' && Boolean(account?.holder);

// ── Reading a CSV file ────────────────────────────────────────────────────────────────────────────────────────────

const DELIMITERS = [',', ';', '\t', '|'];

// The delimiter a file most likely uses: the candidate that appears on every one of its first lines, the most often.
export function gaGuessDelimiter(text) {
  const lines = String(text ?? '').split(/\r?\n/).filter(l => l.trim()).slice(0, 8);
  let best = ',';
  let bestCount = 0;
  for (const d of DELIMITERS) {
    const counts = lines.map(l => l.split(d).length - 1);
    const least = counts.length ? Math.min(...counts) : 0;
    if (least > bestCount) { best = d; bestCount = least; }
  }
  return best;
}

// A CSV file's text as rows of cells (strings), the RFC 4180 way: a cell may be quoted, a quote inside a quoted cell is doubled, and a
// quoted cell may hold the delimiter or a line break. A byte-order mark is dropped. Lines end in \n or \r\n.
export function gaParseCsv(text, { delimiter = null } = {}) {
  let s = String(text ?? '');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  const d = delimiter ?? gaGuessDelimiter(s);
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cell += '"'; i += 2; continue; }
        quoted = false; i += 1; continue;
      }
      cell += ch; i += 1; continue;
    }
    if (ch === '"' && cell === '') { quoted = true; i += 1; continue; }
    if (ch === d) { row.push(cell); cell = ''; i += 1; continue; }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && s[i + 1] === '\n') i += 1;
      row.push(cell); rows.push(row); row = []; cell = ''; i += 1; continue;
    }
    cell += ch; i += 1;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return { rows, delimiter: d };
}

// ── The columns of a statement ────────────────────────────────────────────────────────────────────────────────────

// What a column of a statement can hold. `amount` is one signed column (or one with Dr/Cr written in it, or beside it in `drcr`), for
// the banks that print one amount column instead of two.
export const GA_STATEMENT_ROLES = Object.freeze([
  Object.freeze({ key: 'date', label: 'Date', required: true }),
  Object.freeze({ key: 'value_date', label: 'Value date' }),
  Object.freeze({ key: 'description', label: 'Description' }),
  Object.freeze({ key: 'reference', label: 'Reference / cheque no.' }),
  Object.freeze({ key: 'withdrawal', label: 'Withdrawal (debit)' }),
  Object.freeze({ key: 'deposit', label: 'Deposit (credit)' }),
  Object.freeze({ key: 'amount', label: 'Amount (one column)' }),
  Object.freeze({ key: 'drcr', label: 'Dr / Cr' }),
  Object.freeze({ key: 'balance', label: 'Balance' }),
]);
const ROLE_KEYS = GA_STATEMENT_ROLES.map(r => r.key);

// A header cell as it is compared: lower case, every run of anything that is not a letter or a digit one space.
export const gaHeaderText = cell => String(cell ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// The words Indian banks head their columns with, by role, compared whole (after gaHeaderText).
const ROLE_WORDS = Object.freeze({
  value_date: ['value date', 'value dt', 'val date', 'val dt', 'value'],
  date: ['txn date', 'transaction date', 'tran date', 'trans date', 'date', 'posting date', 'post date', 'txn dt', 'tran dt', 'book date',
    'entry date', 'transaction dt'],
  description: ['description', 'narration', 'particulars', 'details', 'transaction details', 'remarks', 'transaction remarks',
    'transaction description', 'narrative', 'transaction particulars'],
  reference: ['ref no', 'reference', 'reference no', 'ref no cheque no', 'chq no', 'cheque no', 'cheque number', 'chq ref no',
    'chq ref number', 'utr', 'utr no', 'ref', 'instrument no', 'instrument number', 'chqno', 'cheque', 'chq', 'cheque ref no'],
  withdrawal: ['withdrawal', 'withdrawals', 'withdrawal amt', 'withdrawal amount', 'debit', 'debit amount', 'debits', 'dr', 'dr amount',
    'withdrawal dr', 'debit amt', 'withdrawal amt inr', 'paid out', 'debit inr', 'withdrawal inr'],
  deposit: ['deposit', 'deposits', 'deposit amt', 'deposit amount', 'credit', 'credit amount', 'credits', 'cr', 'cr amount',
    'deposit cr', 'credit amt', 'deposit amt inr', 'paid in', 'credit inr', 'deposit inr'],
  amount: ['amount', 'transaction amount', 'amt', 'txn amount', 'amount inr', 'transaction amount inr'],
  drcr: ['dr cr', 'cr dr', 'type', 'transaction type', 'dr cr indicator', 'debit credit', 'txn type'],
  balance: ['balance', 'closing balance', 'running balance', 'available balance', 'bal', 'balance inr', 'balance amt', 'closing bal',
    'balance amount'],
});

// The role a header cell names, or null: a whole-word match first, then the key words a heading is built around.
export function gaHeaderRole(cell) {
  const text = gaHeaderText(cell);
  if (!text) return null;
  for (const role of ROLE_KEYS) if (ROLE_WORDS[role].includes(text)) return role;
  if (/\bwithdraw/.test(text)) return 'withdrawal';
  if (/\bdeposit/.test(text)) return 'deposit';
  if (/\bbalance\b/.test(text)) return 'balance';
  if (/\b(narration|description|particular)/.test(text)) return 'description';
  if (/\bvalue\b/.test(text) && /\b(date|dt)\b/.test(text)) return 'value_date';
  if (/\b(date|dt)\b/.test(text)) return 'date';
  if (/\b(chq|cheque|utr|ref|reference|instrument)\b/.test(text)) return 'reference';
  if (/\bdebit\b/.test(text)) return 'withdrawal';
  if (/\bcredit\b/.test(text)) return 'deposit';
  if (/\bamount\b/.test(text)) return 'amount';
  return null;
}

// Where a header row puts each role: { role: column index }, the first column that names each role.
export function gaDetectStatementColumns(headerCells) {
  const mapping = {};
  (Array.isArray(headerCells) ? headerCells : []).forEach((cell, index) => {
    const role = gaHeaderRole(cell);
    if (role && !has(mapping, role)) mapping[role] = index;
  });
  return mapping;
}

// Whether a mapping can be read: a date column, and the money either as two columns (withdrawal and deposit, or one of them) or as one.
export function gaMappingProblem(mapping) {
  const m = mapping ?? {};
  if (!isInt(m.date)) return 'Say which column holds the date.';
  if (!isInt(m.withdrawal) && !isInt(m.deposit) && !isInt(m.amount)) {
    return 'Say which columns hold the money: Withdrawal and Deposit, or one Amount column.';
  }
  if (isInt(m.amount) && (isInt(m.withdrawal) || isInt(m.deposit))) {
    return 'Use either the Withdrawal and Deposit columns or one Amount column, not both.';
  }
  const used = Object.values(m).filter(isInt);
  if (new Set(used).size !== used.length) return 'Each column can hold one thing only.';
  return null;
}

// The header row of a statement, among its first `scan` rows: the first row whose columns read as a statement's (a date, and money).
// { index, mapping } or null. A bank's export often has the account's name and address above the table.
export function gaFindStatementHeader(rows, { scan = 30 } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  for (let i = 0; i < Math.min(scan, list.length); i += 1) {
    const mapping = gaDetectStatementColumns(list[i]);
    if (!gaMappingProblem(mapping)) return { index: i, mapping };
  }
  return null;
}

// What is saved for an account, so the next statement from the same bank needs no mapping: the header row's words and the column
// each role took, the date format, and how many rows below the header the lines start.
export function gaSavedMappingOf({ header = [], mapping = {}, date_format = 'auto', gap = 1 } = {}) {
  const columns = {};
  for (const role of ROLE_KEYS) if (isInt(mapping[role]) && mapping[role] >= 0) columns[role] = mapping[role];
  return {
    header: (Array.isArray(header) ? header : []).slice(0, 60).map(gaHeaderText),
    columns,
    date_format: GA_DATE_FORMATS.some(f => f.key === date_format) ? date_format : 'auto',
    gap: isInt(gap) && gap >= 1 && gap <= 10 ? gap : 1,
  };
}

// A saved mapping, applied to a new file: the row whose words are the saved header's, among the first `scan` rows, and the saved
// columns under it. null when no row reads the same (a different export: the screen maps it again).
export function gaApplySavedMapping(rows, saved, { scan = 30 } = {}) {
  if (!saved || !Array.isArray(saved.header) || !saved.header.length || !saved.columns) return null;
  const list = Array.isArray(rows) ? rows : [];
  const want = saved.header.join('|');
  for (let i = 0; i < Math.min(scan, list.length); i += 1) {
    const words = (Array.isArray(list[i]) ? list[i] : []).map(gaHeaderText);
    while (words.length && !words[words.length - 1]) words.pop();
    if (words.join('|') === want) {
      const mapping = {};
      for (const role of ROLE_KEYS) if (isInt(saved.columns[role])) mapping[role] = saved.columns[role];
      if (gaMappingProblem(mapping)) return null;
      return { index: i, mapping, date_format: saved.date_format ?? 'auto', first_row: i + (saved.gap ?? 1) };
    }
  }
  return null;
}

// ── Dates on a statement ──────────────────────────────────────────────────────────────────────────────────────────

export const GA_DATE_FORMATS = Object.freeze([
  Object.freeze({ key: 'auto', label: 'Work it out' }),
  Object.freeze({ key: 'DMY', label: 'Day first (15/11/2026)' }),
  Object.freeze({ key: 'MDY', label: 'Month first (11/15/2026)' }),
  Object.freeze({ key: 'YMD', label: 'Year first (2026-11-15)' }),
]);
const MONTHS = Object.freeze({ jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 });
const pad2 = n => String(n).padStart(2, '0');
const isoDay = (y, m, d) => {
  const text = `${String(y).padStart(4, '0')}-${pad2(m)}-${pad2(d)}`;
  return gaIsValidDate(text) ? text : null;
};
const fullYear = y => (String(y).length === 2 ? 2000 + Number(y) : Number(y));

// Which way round a statement writes its numeric dates (a/b/yyyy), from its date cells: a first part above 12 can only be a day.
export function gaGuessDateFormat(cells) {
  let dayFirst = false;
  let monthFirst = false;
  for (const cell of Array.isArray(cells) ? cells : []) {
    const m = typeof cell === 'string' ? /^\s*(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})\b/.exec(cell) : null;
    if (!m) continue;
    if (Number(m[1]) > 12) dayFirst = true;
    if (Number(m[2]) > 12) monthFirst = true;
  }
  if (monthFirst && !dayFirst) return 'MDY';
  return 'DMY';
}

// A statement's date cell as 'YYYY-MM-DD', or null when it is not a date. Takes what a bank's CSV or Excel export holds: a day as
// 15/11/2026, 15-11-26, 15.11.2026, 2026-11-15, 15-Nov-2026, 15 Nov 26, Nov 15, 2026, with or without a time after it; an Excel date
// (ExcelJS gives a Date at midnight UTC, read in UTC so no zone moves the day); an Excel serial number. `format` settles 05/11/2026.
export function gaStatementDate(cell, format = 'DMY') {
  if (cell == null || cell === '') return null;
  if (cell instanceof Date) {
    if (Number.isNaN(cell.getTime())) return null;
    return isoDay(cell.getUTCFullYear(), cell.getUTCMonth() + 1, cell.getUTCDate());
  }
  if (typeof cell === 'number') {
    if (!Number.isFinite(cell) || cell < 20000 || cell > 80000) return null;      // 1954 to 2119 as Excel counts days
    const t = new Date(Date.UTC(1899, 11, 30) + Math.floor(cell) * 86400000);
    return isoDay(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
  }
  if (typeof cell !== 'string') return null;
  const s = cell.trim().replace(/[ T]+\d{1,2}:\d{2}(:\d{2})?(\.\d+)?\s*([AaPp][Mm])?\s*$/, '').trim();
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
  if (m) return isoDay(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})[-/. ]+([A-Za-z]{3,9})[-/. ,]+(\d{2}|\d{4})$/.exec(s);
  if (m) {
    const month = MONTHS[m[2].toLowerCase().slice(0, m[2].toLowerCase().startsWith('sept') ? 4 : 3)];
    return month ? isoDay(fullYear(m[3]), month, Number(m[1])) : null;
  }
  m = /^([A-Za-z]{3,9})[-/. ]+(\d{1,2})[-/. ,]+(\d{4})$/.exec(s);
  if (m) {
    const month = MONTHS[m[1].toLowerCase().slice(0, 3)];
    return month ? isoDay(Number(m[3]), month, Number(m[2])) : null;
  }
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(s);
  if (m) {
    const [a, b, y] = [Number(m[1]), Number(m[2]), fullYear(m[3])];
    if (format === 'YMD') return null;
    return format === 'MDY' ? isoDay(y, a, b) : isoDay(y, b, a);
  }
  m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m && /^(19|20)/.test(m[1])) return isoDay(Number(m[1]), Number(m[2]), Number(m[3]));
  return null;
}

// ── Money on a statement ──────────────────────────────────────────────────────────────────────────────────────────

const GROUPED = /^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})(?:\.\d{1,2})?$/;

// An amount cell as { paise, sign }, or null when it is blank ('', '-', '0' and 0.00 are amounts of nothing and read as null too): paise
// is never negative, and sign says which way it was written (-1 for a minus, brackets or a Dr after it; +1 for a Cr after it; 0 for
// neither). A number cell (Excel) is rounded to the paisa once. Commas group digits the Western or the Indian way; anything else, more
// than two decimals included, is refused with an Error naming the cell (`where`), never guessed at.
export function gaStatementAmount(cell, where = 'A cell') {
  if (cell == null) return null;
  const refuse = () => new Error(`${where}: "${String(cell).slice(0, 30)}" can't be read as an amount.`);
  if (typeof cell === 'number') {
    if (!Number.isFinite(cell)) throw refuse();
    const paise = Math.round(Math.abs(cell) * 100);
    if (paise >= GA_MAX_PAISE) throw refuse();
    return paise === 0 ? null : { paise, sign: cell < 0 ? -1 : 0 };
  }
  if (typeof cell !== 'string') throw refuse();
  let s = cell.replace(/₹|INR|Rs\.?/gi, '').replace(/\s+/g, '');
  if (s === '' || s === '-' || s === '--') return null;
  let sign = 0;
  const side = /(cr|dr)\.?$/i.exec(s);
  if (side) { sign = side[1].toLowerCase() === 'dr' ? -1 : 1; s = s.slice(0, side.index); }
  if (s.startsWith('(') && s.endsWith(')')) { if (sign === 1) throw refuse(); sign = -1; s = s.slice(1, -1); }
  if (s.startsWith('-')) { if (sign === 1) throw refuse(); sign = -1; s = s.slice(1); } else if (s.startsWith('+')) s = s.slice(1);
  if (!GROUPED.test(s)) throw refuse();
  const [whole, decimals = ''] = s.replace(/,/g, '').split('.');
  const paise = Number(whole) * 100 + Number(decimals.padEnd(2, '0'));
  if (paise >= GA_MAX_PAISE) throw refuse();
  return paise === 0 ? null : { paise, sign };
}

// A Dr/Cr cell: 'out' (a withdrawal), 'in' (a deposit) or null.
export function gaDrCrSide(cell) {
  const text = String(cell ?? '').trim().toLowerCase().replace(/\.$/, '');
  if (/^(dr|d|debit|w|wdl|withdrawal|db)$/.test(text)) return 'out';
  if (/^(cr|c|credit|dep|deposit)$/.test(text)) return 'in';
  return null;
}

const cellText = (cell, max) => {
  if (cell == null) return null;
  const text = (cell instanceof Date ? cell.toISOString().slice(0, 10) : String(cell)).replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : null;
};
const blankCell = cell => cell == null || (typeof cell === 'string' && cell.trim() === '');
const SUMMARY_ROW = /\b(total|totals|opening|closing|balance|b\/f|c\/f|brought forward|carried forward|statement summary)\b/i;

// The lines of a statement, under a layout { mapping, first_row, date_format }: `first_row` is the index (in `rows`) of the first line
// under the header. Answers { lines, problems, skipped }:
//   lines     [{ row_no, txn_date, value_date, description, reference, withdrawal_paise, deposit_paise, balance_paise }], row_no the row
//             in the file counting from 1; balance_paise signed (negative is an overdrawn account), or null with no balance column
//   problems  [{ row_no, message }]: a row with money that cannot be read, or with money on both sides, or money and no date
//   skipped   how many rows were not lines: blank rows, and rows with no money at all (an opening balance, a heading, a total)
// A row with money must have a date; a row with neither is not a line. Nothing is rounded but an Excel number, to the paisa.
export function gaStatementLines(rows, { mapping, first_row = 1, date_format = 'auto' } = {}) {
  const problem = gaMappingProblem(mapping);
  if (problem) return { lines: [], problems: [{ row_no: 0, message: problem }], skipped: 0 };
  const list = Array.isArray(rows) ? rows : [];
  const col = role => (isInt(mapping[role]) ? mapping[role] : null);
  const cellAt = (row, role) => (col(role) == null ? null : row[col(role)]);
  const format = date_format === 'auto' || !date_format ? gaGuessDateFormat(list.slice(first_row).map(r => (Array.isArray(r) ? r[col('date')] : null))) : date_format;
  const lines = [];
  const problems = [];
  let skipped = 0;
  for (let i = Math.max(0, first_row); i < list.length; i += 1) {
    const row = Array.isArray(list[i]) ? list[i] : [];
    const rowNo = i + 1;
    if (row.every(blankCell)) { skipped += 1; continue; }
    // The header again (an export that repeats it on every page), or a summary row (opening, closing, totals): not a line.
    const dated = gaStatementDate(cellAt(row, 'date'), format);
    if (!dated && gaHeaderRole(cellAt(row, 'date')) === 'date') { skipped += 1; continue; }
    if (!dated && SUMMARY_ROW.test(`${cellText(cellAt(row, 'date'), 60) ?? ''} ${cellText(cellAt(row, 'description'), 120) ?? ''}`)) { skipped += 1; continue; }
    let withdrawal = 0;
    let deposit = 0;
    let balance = null;
    try {
      if (col('amount') != null) {
        const amount = gaStatementAmount(cellAt(row, 'amount'), `Row ${rowNo}`);
        if (amount) {
          const side = col('drcr') != null ? gaDrCrSide(cellAt(row, 'drcr')) : (amount.sign === -1 ? 'out' : 'in');
          if (side == null) throw new Error(`Row ${rowNo}: the Dr/Cr column says "${String(cellAt(row, 'drcr') ?? '').slice(0, 12)}", which is neither.`);
          if (side === 'out') withdrawal = amount.paise; else deposit = amount.paise;
        }
      } else {
        withdrawal = gaStatementAmount(cellAt(row, 'withdrawal'), `Row ${rowNo}`)?.paise ?? 0;
        deposit = gaStatementAmount(cellAt(row, 'deposit'), `Row ${rowNo}`)?.paise ?? 0;
      }
      if (col('balance') != null) {
        const b = gaStatementAmount(cellAt(row, 'balance'), `Row ${rowNo}`);
        balance = b ? (b.sign === -1 ? 0 - b.paise : b.paise) : (blankCell(cellAt(row, 'balance')) ? null : 0);
      }
    } catch (e) {
      problems.push({ row_no: rowNo, message: e.message });
      continue;
    }
    const txnDate = dated;
    if (!withdrawal && !deposit) { skipped += 1; continue; }
    if (!txnDate) {
      problems.push({ row_no: rowNo, message: `Row ${rowNo} has money but no date that can be read ("${String(cellAt(row, 'date') ?? '').slice(0, 20)}").` });
      continue;
    }
    if (withdrawal && deposit) {
      problems.push({ row_no: rowNo, message: `Row ${rowNo} has both a withdrawal and a deposit. A statement line is one or the other.` });
      continue;
    }
    lines.push({
      row_no: rowNo,
      txn_date: txnDate,
      value_date: col('value_date') == null ? null : gaStatementDate(cellAt(row, 'value_date'), format),
      description: cellText(cellAt(row, 'description'), 500),
      reference: cellText(cellAt(row, 'reference'), 100),
      withdrawal_paise: withdrawal,
      deposit_paise: deposit,
      balance_paise: balance,
    });
  }
  return { lines, problems, skipped };
}

// The statement's period and balances, from its lines in file order: { from, to, opening_paise, closing_paise }. The opening is the
// first line's balance before it moved; either balance is null when the statement has no balance column.
export function gaStatementSummary(lines) {
  const list = Array.isArray(lines) ? lines : [];
  if (!list.length) return { from: null, to: null, opening_paise: null, closing_paise: null, count: 0 };
  const days = list.map(l => l.txn_date).sort();
  const first = list[0];
  const last = list[list.length - 1];
  const opening = first.balance_paise == null ? null : first.balance_paise - first.deposit_paise + first.withdrawal_paise;
  return { from: days[0], to: days[days.length - 1], opening_paise: opening, closing_paise: last.balance_paise ?? null, count: list.length };
}

// ── Telling a line from its duplicate ─────────────────────────────────────────────────────────────────────────────

// Text as it is compared for a duplicate: capitals, letters and digits only, single spaces.
export const gaNormText = value => String(value ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();

// What a line's fingerprint is made from (the server hashes it): the account, the date, both amounts, the running balance, the words
// and the reference, and which of the identical lines of one file this is (two ₹590 charges on one day with no balance column are
// two lines). A second import of the same lines makes the same fingerprints, which the database holds once per account.
export function gaLineFingerprintText(accountId, line, occurrence = 0) {
  return [
    accountId, line.txn_date, line.withdrawal_paise ?? 0, line.deposit_paise ?? 0, line.balance_paise ?? '',
    gaNormText(line.description), gaNormText(line.reference), occurrence,
  ].join('|');
}

// SHA-256 of bytes (a Uint8Array or ArrayBuffer) or of text (as UTF-8), as 64 lower-case hex digits. Written out here because
// crypto.subtle is there only on https or localhost, and the plant's tablets may reach the ERP over plain http.
const K256 = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be,
  0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa,
  0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85,
  0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
  0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
  0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
const rotr = (x, n) => (x >>> n) | (x << (32 - n));
function utf8(text) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text);
  const out = [];
  const s = unescape(encodeURIComponent(text));   // the old browsers' way to UTF-8
  for (let i = 0; i < s.length; i += 1) out.push(s.charCodeAt(i));
  return new Uint8Array(out);
}
export function gaSha256Hex(input) {
  const bytes = typeof input === 'string' ? utf8(input) : input instanceof Uint8Array ? input : new Uint8Array(input);
  const length = bytes.length;
  const padded = new Uint8Array(Math.ceil((length + 9) / 64) * 64);
  padded.set(bytes);
  padded[length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor((length * 8) / 0x100000000));
  view.setUint32(padded.length - 4, (length * 8) >>> 0);
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let t = 0; t < 16; t += 1) w[t] = view.getUint32(offset + t * 4);
    for (let t = 16; t < 64; t += 1) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let t = 0; t < 64; t += 1) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K256[t] + w[t]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
  }
  return h.map(x => x.toString(16).padStart(8, '0')).join('');
}

// ── Matching ──────────────────────────────────────────────────────────────────────────────────────────────────────

// A 'YYYY-MM-DD' day as a whole number of days, read as text (no zone can move it).
export function gaDayNumber(day) {
  const m = typeof day === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(day) : null;
  return m ? Math.round(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86400000) : NaN;
}
export const gaDaysApart = (a, b) => Math.abs(gaDayNumber(a) - gaDayNumber(b));

// Words that say how money moved, not whose it was: they tell no line from another.
const STOP_WORDS = new Set(['NEFT', 'RTGS', 'IMPS', 'UPI', 'INB', 'TRF', 'TRANSFER', 'PAYMENT', 'PAID', 'RECEIVED', 'CREDIT', 'DEBIT',
  'BANK', 'LIMITED', 'LTD', 'PVT', 'PRIVATE', 'LLP', 'UTR', 'CHQ', 'CHEQUE', 'CLG', 'CLEARING', 'INWARD', 'OUTWARD', 'FROM', 'ACCOUNT',
  'BRANCH', 'AGAINST', 'THE', 'AND', 'FOR', 'VIA', 'REF', 'CASH', 'DEPOSIT', 'WITHDRAWAL', 'BY', 'TO', 'CR', 'DR', 'INR', 'RS', 'ONLINE',
  'MOBILE', 'BILL', 'BILLS', 'PART', 'BALANCE', 'ADVANCE', 'VOUCHER']);

// The words of a text that can tie a statement line to an entry: capitals, letters and digits, four characters or more, the words
// that only say how money moved left out (a UTR, a cheque number, a party's name stay).
export function gaRefTokens(text) {
  const tokens = new Set();
  for (const word of String(text ?? '').toUpperCase().split(/[^A-Z0-9]+/)) {
    if (word.length >= 4 && !STOP_WORDS.has(word)) tokens.add(word);
  }
  return tokens;
}

// The runs of digits in a text, without their leading zeros ('CHQ 004512' has '4512'): a cheque number is matched this way.
const digitRuns = text => new Set((String(text ?? '').match(/\d{4,}/g) ?? []).map(run => String(Number(run))));

const lineSide = l => (l.deposit_paise > 0 ? 'in' : 'out');
const lineAmount = l => (l.deposit_paise > 0 ? l.deposit_paise : l.withdrawal_paise);
const entrySide = e => (e.debit_paise > 0 ? 'in' : 'out');
const entryAmount = e => (e.debit_paise > 0 ? e.debit_paise : e.credit_paise);
const entryKey = e => `${e.voucher_id}:${e.line_no}`;

// The suggestions for statement lines and book entries that are not matched yet (Tally's potential matches, Alt+S). Each is
//   { kind: 'one' | 'entries' | 'lines' | 'drafted', bank_line_ids, entries: [{ voucher_id, line_no }], amount_paise, confidence,
//     score, reasons }
// confidence 'exact' (the same amount, within `days` of each other, and a reference or a cheque number in common, or a voucher made
// from the very line), 'likely' (the same amount within `days`, or two entries that make up one line, or two lines one entry) or
// 'possible' (the same amount and a reference in common, up to `wide` days apart). Each line and each entry is in one suggestion at
// most, the best first. A word that half the entries share (a book's own name, say) is no reference.
//   lines    [{ id, txn_date, description, reference, withdrawal_paise, deposit_paise, drafted_voucher_id }]
//   entries  [{ voucher_id, line_no, voucher_date, debit_paise, credit_paise, number, reference, narration, line_narration, against,
//               cheque_no }]
export function gaSuggestMatches(lines, entries, { days = 3, wide = 10 } = {}) {
  const L = (Array.isArray(lines) ? lines : []).filter(l => lineAmount(l) > 0).map(l => ({
    l, side: lineSide(l), amount: lineAmount(l), day: gaDayNumber(l.txn_date),
    tokens: gaRefTokens(`${l.description ?? ''} ${l.reference ?? ''}`), digits: digitRuns(`${l.description ?? ''} ${l.reference ?? ''}`),
  })).sort((a, b) => a.day - b.day || a.l.id - b.l.id);
  const E = (Array.isArray(entries) ? entries : []).filter(e => entryAmount(e) > 0).map(e => ({
    e, key: entryKey(e), side: entrySide(e), amount: entryAmount(e), day: gaDayNumber(e.voucher_date),
    tokens: gaRefTokens(`${e.reference ?? ''} ${e.narration ?? ''} ${e.line_narration ?? ''} ${e.against ?? ''}`),
    cheque: e.cheque_no && /^\d+$/.test(String(e.cheque_no)) ? String(Number(e.cheque_no)) : null,
  })).sort((a, b) => a.day - b.day || a.e.voucher_id - b.e.voucher_id || a.e.line_no - b.e.line_no);
  const df = new Map();
  for (const x of E) for (const t of x.tokens) df.set(t, (df.get(t) ?? 0) + 1);
  const distinctive = t => !(E.length >= 4 && (df.get(t) ?? 0) > E.length / 2);
  const usedLines = new Set();
  const usedEntries = new Set();
  const out = [];
  const take = (kind, ls, es, confidence, score, reasons) => {
    ls.forEach(x => usedLines.add(x.l.id));
    es.forEach(x => usedEntries.add(x.key));
    out.push({
      kind, bank_line_ids: ls.map(x => x.l.id), entries: es.map(x => ({ voucher_id: x.e.voucher_id, line_no: x.e.line_no })),
      amount_paise: ls.reduce((s, x) => s + x.amount, 0), confidence, score, reasons, first_day: Math.min(...ls.map(x => x.day)),
    });
  };

  // A voucher made from statement lines (F7, Alt+F7), now posted: its entry on this account is those lines' match.
  const byVoucher = new Map();
  for (const x of L) if (x.l.drafted_voucher_id != null) byVoucher.set(x.l.drafted_voucher_id, [...(byVoucher.get(x.l.drafted_voucher_id) ?? []), x]);
  for (const [voucherId, ls] of byVoucher) {
    const es = E.filter(x => x.e.voucher_id === voucherId && !usedEntries.has(x.key));
    const total = ls.reduce((s, x) => s + x.amount, 0);
    const one = es.find(x => x.side === ls[0].side && x.amount === total && ls.every(y => y.side === x.side));
    if (one) take('drafted', ls, [one], 'exact', 100, ['The voucher was made from this statement line' + (ls.length > 1 ? ' and the others with it' : '')]);
  }

  // One line, one entry.
  const pairs = [];
  for (const x of L) {
    if (usedLines.has(x.l.id)) continue;
    for (const y of E) {
      if (usedEntries.has(y.key) || x.side !== y.side || x.amount !== y.amount) continue;
      const apart = Math.abs(x.day - y.day);
      if (!(apart <= wide)) continue;
      const reasons = ['Same amount'];
      let score = 10;
      const cheque = y.cheque != null && x.digits.has(y.cheque);
      const refs = [...y.tokens].filter(t => x.tokens.has(t) && distinctive(t));
      if (apart <= days) { score += (days - apart) + 2; reasons.push(apart === 0 ? 'Same day' : `${apart} day${apart === 1 ? '' : 's'} apart`); }
      else reasons.push(`${apart} days apart`);
      if (cheque) { score += 6; reasons.push(`Cheque no. ${y.e.cheque_no}`); }
      if (refs.length) { score += 3 * Math.min(2, refs.length); reasons.push(`Reference ${refs.slice(0, 2).join(', ')}`); }
      const strong = cheque || refs.length > 0;
      const confidence = apart <= days ? (strong ? 'exact' : 'likely') : (strong ? 'possible' : null);
      if (confidence) pairs.push({ x, y, score, apart, reasons, confidence });
    }
  }
  pairs.sort((a, b) => b.score - a.score || a.apart - b.apart || a.x.l.id - b.x.l.id || a.y.e.voucher_id - b.y.e.voucher_id || a.y.e.line_no - b.y.e.line_no);
  for (const p of pairs) {
    if (usedLines.has(p.x.l.id) || usedEntries.has(p.y.key)) continue;
    take('one', [p.x], [p.y], p.confidence, p.score, p.reasons);
  }

  // Two entries that make up one line (a deposit of two cheques), within `days` of it.
  for (const x of L) {
    if (usedLines.has(x.l.id)) continue;
    const near = E.filter(y => !usedEntries.has(y.key) && y.side === x.side && y.amount < x.amount && Math.abs(y.day - x.day) <= days);
    let found = null;
    for (let i = 0; i < near.length && !found; i += 1) {
      for (let j = i + 1; j < near.length && !found; j += 1) if (near[i].amount + near[j].amount === x.amount) found = [near[i], near[j]];
    }
    if (found) take('entries', [x], found, 'likely', 8, ['Two entries make up the line', 'Within 3 days']);
  }
  // Two lines that make up one entry (a payment the bank debited in two parts).
  for (const y of E) {
    if (usedEntries.has(y.key)) continue;
    const near = L.filter(x => !usedLines.has(x.l.id) && x.side === y.side && x.amount < y.amount && Math.abs(y.day - x.day) <= days);
    let found = null;
    for (let i = 0; i < near.length && !found; i += 1) {
      for (let j = i + 1; j < near.length && !found; j += 1) if (near[i].amount + near[j].amount === y.amount) found = [near[i], near[j]];
    }
    if (found) take('lines', found, [y], 'likely', 8, ['Two statement lines make up the entry', 'Within 3 days']);
  }
  const order = { exact: 0, likely: 1, possible: 2 };
  return out.sort((a, b) => order[a.confidence] - order[b.confidence] || a.first_day - b.first_day || a.bank_line_ids[0] - b.bank_line_ids[0])
    .map(({ first_day, ...rest }) => rest);
}

// Why a hand-picked set of statement lines and book entries cannot be matched, as a sentence, or null when it can: at least one of
// each; one line to several entries or several lines to one entry, never several to several; all on one side (deposits with
// receipts, withdrawals with payments); and the two totals equal to the paisa.
export function gaMatchProblem(lines, entries) {
  const ls = Array.isArray(lines) ? lines : [];
  const es = Array.isArray(entries) ? entries : [];
  if (!ls.length) return 'Pick at least one statement line.';
  if (!es.length) return 'Pick at least one book entry.';
  if (ls.length > 1 && es.length > 1) {
    return 'Match one statement line to several book entries, or several lines to one entry — not several to several.';
  }
  const lineSides = new Set(ls.map(lineSide));
  const entrySides = new Set(es.map(entrySide));
  if (lineSides.size > 1) return 'The statement lines picked are a mix of deposits and withdrawals.';
  if (entrySides.size > 1) return 'The book entries picked are a mix of money in and money out.';
  if ([...lineSides][0] !== [...entrySides][0]) {
    return [...lineSides][0] === 'in'
      ? 'A deposit on the statement matches money received in the books (a debit of the bank), not a payment.'
      : 'A withdrawal on the statement matches money paid in the books (a credit of the bank), not a receipt.';
  }
  const lineTotal = ls.reduce((s, l) => s + lineAmount(l), 0);
  const entryTotal = es.reduce((s, e) => s + entryAmount(e), 0);
  if (lineTotal !== entryTotal) {
    return `The statement lines come to ${gaFormatINR(lineTotal)} and the book entries to ${gaFormatINR(entryTotal)}: they must agree to the paisa.`;
  }
  return null;
}

// ── The bank reconciliation statement ─────────────────────────────────────────────────────────────────────────────

// The BRS's figures as on a day. The balance as per the books, then what the bank has not yet done that the books have (an entry
// not cleared: a cheque deposited not yet credited takes away, a cheque issued not yet presented adds back), then what the bank has
// done that the books have not (a statement line not in the books: a credit adds, a debit takes away), gives the balance the bank
// should show. Its difference from the statement's balance is what is left to find; nothing when they agree.
//   uncleared  book entries [{ debit_paise, credit_paise }];  bank_only  statement lines [{ deposit_paise, withdrawal_paise }]
export function gaBrsFigures({ book_balance_paise = 0, statement_balance_paise = null, uncleared = [], bank_only = [] } = {}) {
  const sum = (list, pick) => (Array.isArray(list) ? list : []).reduce((s, x) => s + (Number.isSafeInteger(pick(x)) ? pick(x) : 0), 0);
  const unclearedDeposits = sum(uncleared, e => e.debit_paise);
  const unclearedWithdrawals = sum(uncleared, e => e.credit_paise);
  const bankDeposits = sum(bank_only, l => l.deposit_paise);
  const bankWithdrawals = sum(bank_only, l => l.withdrawal_paise);
  const computed = book_balance_paise - unclearedDeposits + unclearedWithdrawals + bankDeposits - bankWithdrawals;
  return {
    book_balance_paise,
    uncleared_deposits_paise: unclearedDeposits,
    uncleared_withdrawals_paise: unclearedWithdrawals,
    bank_only_deposits_paise: bankDeposits,
    bank_only_withdrawals_paise: bankWithdrawals,
    computed_bank_paise: computed,
    statement_balance_paise: Number.isSafeInteger(statement_balance_paise) ? statement_balance_paise : null,
    difference_paise: Number.isSafeInteger(statement_balance_paise) ? statement_balance_paise - computed : null,
  };
}

// ── Cheques ───────────────────────────────────────────────────────────────────────────────────────────────────────

// A cheque is good for three months from its date: banks do not pay one presented later (RBI circular DBOD.AML.BC.No.47/14.01.001/
// 2011-12 of 4 November 2011, in force from 1 April 2012, which cut the validity from six months to three). Needs confirmation by a
// professional before it drives anything but a warning; here it only marks a cheque "past validity".
export const GA_CHEQUE_VALID_MONTHS = 3;

// The last day a cheque dated `day` may be presented: the same day three months on, or that month's last day when it has no such day.
export function gaChequeValidUntil(day, months = GA_CHEQUE_VALID_MONTHS) {
  if (!gaIsValidDate(day)) return null;
  const [y, m, d] = day.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  return isoDay(target.getUTCFullYear(), target.getUTCMonth() + 1, Math.min(d, lastDay));
}

// Whether a cheque still in hand or out (issued, received, deposited, not cleared) is past its validity on `today`.
export function gaChequePastValidity(cheque, today) {
  if (!cheque || cheque.cleared || !['issued', 'received', 'deposited'].includes(cheque.status)) return false;
  const until = gaChequeValidUntil(cheque.dated_on);
  return Boolean(until && gaIsValidDate(today) && today > until);
}

// A cheque number as its leaf prints it: the digits of its book, zero-padded (000101).
export const gaChequeNoText = (n, digits = 6) => String(n).padStart(digits, '0');

// The print layout of a CTS-2010 leaf (RBI's cheque standard: about 8 × 3.67 inches, 203 × 93 mm). Positions are millimetres from the
// leaf's top-left corner and are a starting point only: a test print on a blank leaf settles them, and the account's own layout
// (Banking › Accounts › Cheque printing) overrides any of them. `offset_*` moves everything at once, for a printer that feeds off true.
export const GA_CTS_LAYOUT = Object.freeze({
  name: 'CTS-2010 leaf',
  width_mm: 203, height_mm: 93, offset_x_mm: 0, offset_y_mm: 0, font_pt: 11,
  fields: Object.freeze({
    ac_payee: Object.freeze({ x: 8, y: 7, show: true }),
    date: Object.freeze({ x: 154, y: 9, box_mm: 5 }),
    payee: Object.freeze({ x: 18, y: 21, width: 152 }),
    words1: Object.freeze({ x: 32, y: 29.5, width: 130 }),
    words2: Object.freeze({ x: 10, y: 37.5, width: 122 }),
    figures: Object.freeze({ x: 158, y: 36, width: 40 }),
  }),
});
export const GA_CHEQUE_FIELDS = Object.freeze([
  Object.freeze({ key: 'ac_payee', label: 'A/c Payee crossing' }),
  Object.freeze({ key: 'date', label: 'Date (eight boxes)' }),
  Object.freeze({ key: 'payee', label: 'Pay (the payee)' }),
  Object.freeze({ key: 'words1', label: 'Rupees in words, first line' }),
  Object.freeze({ key: 'words2', label: 'Rupees in words, second line' }),
  Object.freeze({ key: 'figures', label: 'Amount in figures' }),
]);
const mm = (value, fallback, max = 300) => (typeof value === 'number' && Number.isFinite(value) && value >= -50 && value <= max ? value : fallback);

// An account's saved layout over the default: every number that is a sensible millimetre figure is taken, anything else falls back.
export function gaChequeLayoutOf(saved) {
  const s = saved && typeof saved === 'object' ? saved : {};
  const fields = {};
  for (const { key } of GA_CHEQUE_FIELDS) {
    const base = GA_CTS_LAYOUT.fields[key];
    const own = s.fields && typeof s.fields[key] === 'object' && s.fields[key] ? s.fields[key] : {};
    fields[key] = {
      x: mm(own.x, base.x), y: mm(own.y, base.y),
      ...(has(base, 'width') ? { width: mm(own.width, base.width) } : {}),
      ...(has(base, 'box_mm') ? { box_mm: mm(own.box_mm, base.box_mm, 20) } : {}),
      ...(has(base, 'show') ? { show: typeof own.show === 'boolean' ? own.show : base.show } : {}),
    };
  }
  return {
    name: typeof s.name === 'string' && s.name.trim() ? s.name.trim().slice(0, 60) : GA_CTS_LAYOUT.name,
    width_mm: mm(s.width_mm, GA_CTS_LAYOUT.width_mm), height_mm: mm(s.height_mm, GA_CTS_LAYOUT.height_mm),
    offset_x_mm: mm(s.offset_x_mm, 0, 50), offset_y_mm: mm(s.offset_y_mm, 0, 50),
    font_pt: typeof s.font_pt === 'number' && s.font_pt >= 7 && s.font_pt <= 18 ? s.font_pt : GA_CTS_LAYOUT.font_pt,
    fields,
  };
}

// The amount as a cheque's box takes it: rupees grouped the Indian way, the paise only when there are any, then /- (**1,50,000/-).
export function gaChequeFigures(paise) {
  if (!Number.isSafeInteger(paise) || paise <= 0) return '';
  const text = gaFormatINR(paise).replace('₹', '');
  return `**${text.endsWith('.00') ? text.slice(0, -3) : text}/-`;
}

// 'DDMMYYYY' for the eight date boxes.
export const gaChequeDateDigits = day => (gaIsValidDate(day) ? `${day.slice(8, 10)}${day.slice(5, 7)}${day.slice(0, 4)}` : '');

// Words wrapped into lines of at most `max` characters, at the spaces.
export function gaWrapWords(text, max) {
  const out = [];
  let line = '';
  for (const word of String(text ?? '').split(/\s+/).filter(Boolean)) {
    if (!line) line = word;
    else if (line.length + 1 + word.length <= max) line += ` ${word}`;
    else { out.push(line); line = word; }
  }
  if (line) out.push(line);
  return out;
}

// What a cheque prints, placed: [{ key, x, y, text, box_mm? }] in millimetres (the offsets added), and `fits`: false when the amount in
// words needs more than the two lines a leaf has. Characters per line come from the field's width at the layout's font size (a
// character is taken as about 0.19 mm a point).
export function gaChequePrintFields(cheque, layoutIn) {
  const layout = gaChequeLayoutOf(layoutIn);
  const f = layout.fields;
  const charsOf = width => Math.max(10, Math.floor(width / (layout.font_pt * 0.19)));
  const words = gaAmountWords(cheque?.amount_paise ?? 0).replace(/^Rupees\s+/i, '');
  const first = gaWrapWords(words, charsOf(f.words1.width));
  const rest = gaWrapWords(first.slice(1).join(' '), charsOf(f.words2.width));
  const placed = (field, extra) => ({ x: field.x + layout.offset_x_mm, y: field.y + layout.offset_y_mm, ...extra });
  const out = [];
  if (f.ac_payee.show) out.push({ key: 'ac_payee', ...placed(f.ac_payee, { text: 'A/c Payee' }) });
  out.push({ key: 'date', ...placed(f.date, { text: gaChequeDateDigits(cheque?.dated_on), box_mm: f.date.box_mm }) });
  out.push({ key: 'payee', ...placed(f.payee, { text: String(cheque?.party_name ?? '') }) });
  out.push({ key: 'words1', ...placed(f.words1, { text: first[0] ?? '' }) });
  out.push({ key: 'words2', ...placed(f.words2, { text: rest.join(' ') }) });
  out.push({ key: 'figures', ...placed(f.figures, { text: gaChequeFigures(cheque?.amount_paise) }) });
  return { layout, fields: out, fits: rest.length <= 1 };
}

// ── Counting cash ─────────────────────────────────────────────────────────────────────────────────────────────────

// The notes and coins a count asks for, in rupees, largest first; anything else (loose coins) is counted as one figure in paise.
export const GA_DENOMINATIONS = Object.freeze([500, 200, 100, 50, 20, 10, 5, 2, 1]);

// The cash a count adds up to, in paise, or an Error naming the first count that is not a whole number of pieces: { "500": 12, …,
// "other_paise": 350 }.
export function gaCountTotal(denominations) {
  const d = denominations && typeof denominations === 'object' ? denominations : {};
  let total = 0;
  for (const note of GA_DENOMINATIONS) {
    const count = d[String(note)];
    if (count == null || count === '' || count === 0) continue;
    if (!Number.isSafeInteger(count) || count < 0 || count > 1000000) throw new Error(`The count of ₹${note} is a whole number of pieces.`);
    total += note * 100 * count;
  }
  const other = d.other_paise;
  if (other != null && other !== 0) {
    if (!Number.isSafeInteger(other) || other < 0 || other >= GA_MAX_PAISE) throw new Error('Loose cash is a whole number of paise.');
    total += other;
  }
  return total;
}

// ── The bank's bulk-payment file ──────────────────────────────────────────────────────────────────────────────────

// What a column of the file can hold. General Accounting keeps no beneficiary's account number: `account_no` is left blank for the
// bank's portal (which knows the payee by the beneficiary code it registered), and `account_last4` is there to check against.
export const GA_PAYMENT_FIELDS = Object.freeze([
  Object.freeze({ key: 'mode', label: 'Payment type (NEFT, RTGS, IMPS)' }),
  Object.freeze({ key: 'beneficiary_code', label: 'Beneficiary code' }),
  Object.freeze({ key: 'beneficiary_name', label: 'Beneficiary name' }),
  Object.freeze({ key: 'account_no', label: 'Beneficiary account no. (left blank)' }),
  Object.freeze({ key: 'account_last4', label: 'Beneficiary account, last 4 digits' }),
  Object.freeze({ key: 'ifsc', label: 'IFSC' }),
  Object.freeze({ key: 'amount', label: 'Amount' }),
  Object.freeze({ key: 'value_date', label: 'Value date' }),
  Object.freeze({ key: 'debit_last4', label: 'Our account, last 4 digits' }),
  Object.freeze({ key: 'reference', label: 'Reference (voucher number)' }),
  Object.freeze({ key: 'remarks', label: 'Remarks (narration)' }),
  Object.freeze({ key: 'email', label: 'Beneficiary e-mail' }),
  Object.freeze({ key: 'phone', label: 'Beneficiary phone' }),
]);
export const GA_PAYMENT_DATE_FORMATS = Object.freeze(['DD/MM/YYYY', 'DD-MM-YYYY', 'YYYY-MM-DD', 'DDMMYYYY', 'MM/DD/YYYY']);
export const GA_PAYMENT_DELIMITERS = Object.freeze([',', ';', '\t', '|']);

// A layout most Indian banks' bulk-upload templates can be mapped onto. A bank's own template is set on the account (the columns,
// their headings, the date format and the delimiter).
export const GA_GENERIC_PAYMENT_LAYOUT = Object.freeze({
  name: 'Generic bank upload',
  delimiter: ',', header: true, date_format: 'DD/MM/YYYY',
  columns: Object.freeze([
    Object.freeze({ field: 'mode', header: 'Payment Type' }),
    Object.freeze({ field: 'beneficiary_code', header: 'Beneficiary Code' }),
    Object.freeze({ field: 'beneficiary_name', header: 'Beneficiary Name' }),
    Object.freeze({ field: 'account_no', header: 'Beneficiary Account No' }),
    Object.freeze({ field: 'ifsc', header: 'IFSC' }),
    Object.freeze({ field: 'amount', header: 'Amount' }),
    Object.freeze({ field: 'value_date', header: 'Value Date' }),
    Object.freeze({ field: 'debit_last4', header: 'Debit Account (last 4)' }),
    Object.freeze({ field: 'reference', header: 'Reference' }),
    Object.freeze({ field: 'remarks', header: 'Remarks' }),
    Object.freeze({ field: 'email', header: 'Beneficiary Email' }),
  ]),
});

// A layout as it is kept and used: a saved one when every part of it reads, else the generic one. A column names a field of
// GA_PAYMENT_FIELDS and a heading of at most 60 characters; one to thirty columns.
export function gaPaymentLayoutProblem(layout) {
  const l = layout && typeof layout === 'object' ? layout : null;
  if (!l) return 'A layout is an object with its columns.';
  if (typeof l.name !== 'string' || !l.name.trim() || l.name.length > 60) return 'Give the layout a name of at most 60 characters.';
  if (!GA_PAYMENT_DELIMITERS.includes(l.delimiter)) return 'The delimiter is a comma, a semicolon, a tab or a bar.';
  if (!GA_PAYMENT_DATE_FORMATS.includes(l.date_format)) return `The date format is one of ${GA_PAYMENT_DATE_FORMATS.join(', ')}.`;
  if (typeof l.header !== 'boolean') return 'Say whether the file starts with a row of headings.';
  if (!Array.isArray(l.columns) || !l.columns.length || l.columns.length > 30) return 'A layout has one to thirty columns.';
  for (const [i, c] of l.columns.entries()) {
    if (!c || !GA_PAYMENT_FIELDS.some(f => f.key === c.field)) return `Column ${i + 1} names nothing the file can hold.`;
    if (typeof c.header !== 'string' || c.header.length > 60 || /[\r\n]/.test(c.header)) return `Column ${i + 1}'s heading is text of at most 60 characters.`;
  }
  return null;
}
export function gaPaymentLayoutOf(saved) {
  return gaPaymentLayoutProblem(saved) ? GA_GENERIC_PAYMENT_LAYOUT : {
    name: saved.name.trim(), delimiter: saved.delimiter, header: saved.header, date_format: saved.date_format,
    columns: saved.columns.map(c => ({ field: c.field, header: c.header })),
  };
}

const paymentDate = (day, format) => {
  if (!gaIsValidDate(day)) return '';
  const [y, m, d] = [day.slice(0, 4), day.slice(5, 7), day.slice(8, 10)];
  return { 'DD/MM/YYYY': `${d}/${m}/${y}`, 'DD-MM-YYYY': `${d}-${m}-${y}`, 'YYYY-MM-DD': day, DDMMYYYY: `${d}${m}${y}`, 'MM/DD/YYYY': `${m}/${d}/${y}` }[format] ?? day;
};

// One cell of a delimited file: quoted when it holds the delimiter, a quote or a line break (a quote doubled), and never starting with
// = + @ (a spreadsheet would run it as a formula). Line breaks inside a value become spaces: a bank's upload takes one line per payment.
export function gaCsvCell(value, delimiter = ',') {
  let text = String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/^[=+@\t]+/, '');
  if (text.includes(delimiter) || text.includes('"')) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

// The file's text: the headings (when the layout has them), then a line per payment, \r\n between lines (the way the banks' upload
// templates are saved). `rows` are [{ mode, beneficiary_code, beneficiary_name, account_last4, ifsc, amount_paise, reference, remarks,
// email, phone }]; `debit_last4` is our account's, `value_on` the day the bank is to pay.
export function gaPaymentFileText(rows, layoutIn, { debit_last4 = '', value_on = '' } = {}) {
  const layout = gaPaymentLayoutOf(layoutIn);
  const d = layout.delimiter;
  const value = (row, field) => {
    switch (field) {
      case 'amount': return gaFromPaise(row.amount_paise);
      case 'value_date': return paymentDate(value_on, layout.date_format);
      case 'debit_last4': return debit_last4 ?? '';
      case 'account_no': return '';
      case 'beneficiary_name': return row.beneficiary_name ?? '';
      default: return row[field] ?? '';
    }
  };
  const lines = [];
  if (layout.header) lines.push(layout.columns.map(c => gaCsvCell(c.header, d)).join(d));
  for (const row of rows) lines.push(layout.columns.map(c => gaCsvCell(value(row, c.field), d)).join(d));
  return `${lines.join('\r\n')}\r\n`;
}

// ── The payment advice ────────────────────────────────────────────────────────────────────────────────────────────

// What the advice says to the payee, in plain words: what was paid, when, how, under which voucher, and against which bills.
export function gaAdviceText({ book_name, payee, amount_paise, paid_on, mode, instrument, number, bills = [] } = {}) {
  const how = [mode, instrument].filter(Boolean).join(' ');
  const against = (Array.isArray(bills) ? bills : []).filter(b => b && b.ref);
  return [
    `Dear ${payee || 'Sir/Madam'},`,
    '',
    `We have paid you ${gaFormatINR(amount_paise)} on ${gaDateText(paid_on)}${how ? ` by ${how}` : ''}${number ? `, our voucher ${number}` : ''}.`,
    ...(against.length ? [`Against: ${against.map(b => `${b.ref} ${gaFormatINR(b.amount_paise)}`).join('; ')}.`] : []),
    '',
    'Regards,',
    book_name || '',
  ].join('\n');
}

// A tap-to-send WhatsApp link (wa.me): the phone's digits, with India's 91 in front of a ten-digit number; no phone opens the
// contact picker. Nothing is sent by the app: the person sends it from WhatsApp.
export function gaWhatsAppLink(phone, text) {
  let digits = String(phone ?? '').replace(/\D/g, '');
  if (digits.length === 10) digits = `91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) digits = `91${digits.slice(1)}`;
  return `https://wa.me/${digits}?text=${encodeURIComponent(String(text ?? ''))}`;
}

// A mailto: link that opens the person's own mail program with the advice written in. Nothing is sent by the app.
export function gaMailtoLink(email, subject, body) {
  const to = String(email ?? '').trim();
  return `mailto:${encodeURIComponent(to).replace(/%40/g, '@')}?subject=${encodeURIComponent(String(subject ?? ''))}&body=${encodeURIComponent(String(body ?? ''))}`;
}

// ── Small words for the screens ───────────────────────────────────────────────────────────────────────────────────

export const GA_CHEQUE_STATUS_LABELS = Object.freeze({
  pending: 'Post-dated', issued: 'Issued', received: 'In hand', deposited: 'Deposited', cancelled: 'Cancelled', bounced: 'Bounced',
  stale: 'Stale', cleared: 'Cleared',
});
export const gaChequeStatusLabel = status => (has(GA_CHEQUE_STATUS_LABELS, status) ? GA_CHEQUE_STATUS_LABELS[status] : String(status ?? '—'));

export const GA_CONFIDENCE_LABELS = Object.freeze({ exact: 'Exact', likely: 'Likely', possible: 'Possible' });
