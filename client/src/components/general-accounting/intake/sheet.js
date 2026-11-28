// Spreadsheet migration (design 2026-11-20 §8.8; master design row C1 "Excel import of masters and transactions"): the two templates
// the Migration screen offers as downloads, and the reading of a filled one (.xlsx through ExcelJS, or .csv) into the rows the
// server stages — the same shape the Tally XML reader gives (lib/general-accounting/tally-xml.js), so one import path checks both.
//
//   Vouchers template   Date · Voucher Type · Voucher No · Ledger · Debit · Credit · Narration · Reference · Bill Ref · Bill Type
//                       one row per line; the rows of one voucher share its date, type and number (a voucher with no number is the
//                       run of rows of one date and type until its debits equal its credits)
//   Masters template    Kind · Name · Under · GSTIN · PAN · State · Opening Dr · Opening Cr · Credit Days · Bill-wise
//                       a Kind of Group or Ledger; Under is the parent group, by its name in the books
//
// Also the error report (gaMigrationErrorCsv): every staged row with a problem, as a CSV a person can fix the file from.
// Pure ESM, no React, no DOM, no bare imports: server tests import it by relative path. The browser's ExcelJS work is the screen's.

import { gaIsValidDate } from '../../../lib/general-accounting/fy.js';
import { gaParseTallyAmount } from '../../../lib/general-accounting/money.js';
import { gaTallyBillType } from '../../../lib/general-accounting/tally-xml.js';

const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
const squash = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const pad2 = n => String(n).padStart(2, '0');

// ── The templates ────────────────────────────────────────────────────────────────────────────

export const GA_SHEET_COLUMNS = Object.freeze({
  vouchers: Object.freeze(['Date', 'Voucher Type', 'Voucher No', 'Ledger', 'Debit', 'Credit', 'Narration', 'Reference', 'Bill Ref', 'Bill Type']),
  masters: Object.freeze(['Kind', 'Name', 'Under', 'GSTIN', 'PAN', 'State', 'Opening Dr', 'Opening Cr', 'Credit Days', 'Bill-wise']),
});

// What each column of a filled sheet may be headed, ignoring capitals, spaces and dots. Tried in order: the first alias that names
// exactly one column wins.
const GA_SHEET_ALIASES = Object.freeze({
  vouchers: Object.freeze({
    date: ['date', 'voucherdate', 'vchdate'],
    type: ['vouchertype', 'vchtype', 'type'],
    number: ['voucherno', 'vouchernumber', 'vchno', 'number', 'no'],
    ledger: ['ledger', 'ledgername', 'account', 'particulars'],
    debit: ['debit', 'dr', 'debitamount', 'debitrs'],
    credit: ['credit', 'cr', 'creditamount', 'creditrs'],
    narration: ['narration', 'remarks', 'description'],
    reference: ['reference', 'ref', 'refno', 'referenceno'],
    bill_ref: ['billref', 'billreference', 'billno', 'billname'],
    bill_type: ['billtype', 'reftype', 'typeofref'],
  }),
  masters: Object.freeze({
    kind: ['kind', 'master', 'mastertype'],
    name: ['name', 'ledgername', 'groupname', 'ledger'],
    under: ['under', 'parent', 'group', 'parentgroup'],
    gstin: ['gstin', 'gstinuin', 'gstno', 'gstnumber'],
    pan: ['pan', 'itpan', 'incometaxno', 'panno'],
    state: ['state', 'statename'],
    opening_dr: ['openingdr', 'openingdebit', 'openingbalancedr'],
    opening_cr: ['openingcr', 'openingcredit', 'openingbalancecr'],
    opening: ['openingbalance', 'opening'],
    credit_days: ['creditdays', 'creditperiod'],
    bill_wise: ['billwise', 'billbybill', 'maintainbalancesbillbybill'],
  }),
});
const GA_SHEET_NEEDS = Object.freeze({ vouchers: ['date', 'type', 'ledger'], masters: ['kind', 'name'] });

// The example rows a template carries, every party and figure invented and marked (Demo). `partyGroup` is the name of one of the
// book's party groups (the server's word for which they are: a group's is_party), for the masters' example ledger; without it the
// example ledger sits under an expense group.
export function gaSheetTemplate(kind, { partyGroup = null } = {}) {
  if (kind === 'vouchers') {
    return {
      kind, sheet: 'Vouchers', columns: GA_SHEET_COLUMNS.vouchers,
      rows: [
        ['03-01-2027', 'Sales', 'DEMO-S-1', 'Northwind Remedies Pvt Ltd (Demo)', '11800.00', '', 'Cartons supplied (Demo)', '', 'DEMO-S-1', 'New Ref'],
        ['03-01-2027', 'Sales', 'DEMO-S-1', 'Sales - Cartons (Demo)', '', '10000.00', '', '', '', ''],
        ['03-01-2027', 'Sales', 'DEMO-S-1', 'Output IGST (Demo)', '', '1800.00', '', '', '', ''],
        ['10-01-2027', 'Receipt', 'DEMO-R-1', 'Demo Bank Current A/c 1234', '11800.00', '', 'Received against DEMO-S-1 (Demo)', 'UTR DEMO1', '', ''],
        ['10-01-2027', 'Receipt', 'DEMO-R-1', 'Northwind Remedies Pvt Ltd (Demo)', '', '11800.00', '', '', 'DEMO-S-1', 'Agst Ref'],
      ],
      notes: [
        'One row per line. The rows of one voucher share its Date, Voucher Type and Voucher No.',
        'Dates are day first: 03-01-2027, 03/01/2027 or a date cell. Amounts in rupees with up to two decimals.',
        'Voucher Type: Journal, Receipt, Payment, Contra, Sales, Purchase, Credit Note or Debit Note (or your Tally type names, mapped on the next step).',
        'Bill Type: New Ref, Agst Ref, Advance or On Account, on a party\'s line only; Bill Ref is the bill\'s number.',
        'Every voucher must balance: its debits equal its credits.',
      ],
    };
  }
  if (kind === 'masters') {
    return {
      kind, sheet: 'Masters', columns: GA_SHEET_COLUMNS.masters,
      rows: [
        ['Group', 'Factory Expenses (Demo)', 'Direct Expenses', '', '', '', '', '', '', ''],
        ['Ledger', 'Freight Inward (Demo)', 'Factory Expenses (Demo)', '', '', '', '', '', '', ''],
        ...(partyGroup ? [['Ledger', 'Sunvale Foods Pvt Ltd (Demo)', partyGroup, '', '', 'Punjab', '', '', '30', 'Yes']] : []),
      ],
      notes: [
        'Kind is Group or Ledger. Under is the parent group, by its name in the books (Tally\'s group names).',
        'GSTIN and PAN are checked; a state is its name or its two-digit code.',
        'Opening balances are shown with the import and sent to Setup > Opening Balances, where they tie out to the trial balance.',
      ],
    };
  }
  throw new Error(`Unknown template "${kind}"`);
}

// ── CSV ──────────────────────────────────────────────────────────────────────────────────────

// RFC 4180 CSV, as Excel saves it: quoted fields with "" for a quote, commas, semicolons or tabs between fields (whichever the first
// line uses most), CRLF or LF, a byte-order mark. Answers rows of strings.
export function gaCsvRows(text) {
  const s = String(text ?? '').replace(/^﻿/, '');
  const firstLine = s.split(/\r?\n/, 1)[0] ?? '';
  const counts = [',', ';', '\t'].map(d => [d, firstLine.split(d).length - 1]);
  const sep = counts.sort((a, b) => b[1] - a[1])[0][1] > 0 ? counts[0][0] : ',';
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === sep) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i += 1;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// A CSV field: quoted when it holds a comma, a quote or a line break, and when it could be read as a formula by a spreadsheet
// (a leading =, +, - or @ is prefixed with a quote mark, so a figure from a file never runs as a formula).
const csvField = v => {
  let t = v == null ? '' : String(v);
  if (/^[=+\-@]/.test(t) && !/^-?\d/.test(t)) t = `'${t}`;
  return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
export const gaCsvText = rows => `${rows.map(r => r.map(csvField).join(',')).join('\r\n')}\r\n`;

// ── Reading a filled sheet ───────────────────────────────────────────────────────────────────

const headKey = v => squash(v instanceof Date ? '' : v).toLowerCase().replace(/[\s.\-_/()]+/g, '');

// The header row and the column of each field, from the top 15 rows: { at, columns: { field: index } }, or null when no row names
// the columns the kind needs.
export function gaSheetHeader(rows, kind) {
  const aliases = GA_SHEET_ALIASES[kind];
  if (!aliases) throw new Error(`Unknown sheet "${kind}"`);
  for (let at = 0; at < Math.min(rows.length, 15); at += 1) {
    const keys = (rows[at] ?? []).map(headKey);
    const columns = {};
    for (const [field, names] of Object.entries(aliases)) {
      for (const name of names) {
        const hits = keys.map((k, i) => (k === name ? i : -1)).filter(i => i >= 0 && !Object.values(columns).includes(i));
        if (hits.length === 1) { columns[field] = hits[0]; break; }
      }
    }
    if (GA_SHEET_NEEDS[kind].every(f => has(columns, f))) return { at, columns };
  }
  return null;
}

// A cell as a day, 'YYYY-MM-DD', day first (03-01-2027, 03/01/2027, 3.1.27, 3-Jan-2027), an ISO date, a Date cell (by its UTC day, as
// ExcelJS builds them) or an Excel day number; null when it is none.
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
export function gaSheetDate(cell) {
  let y; let m; let d;
  if (cell instanceof Date) {
    if (Number.isNaN(cell.getTime())) return null;
    [y, m, d] = [cell.getUTCFullYear(), cell.getUTCMonth() + 1, cell.getUTCDate()];
  } else if (typeof cell === 'number' && Number.isInteger(cell) && cell > 20000 && cell < 80000) {
    const t = new Date(Date.UTC(1899, 11, 30) + cell * 86400000);
    [y, m, d] = [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()];
  } else {
    const s = squash(cell);
    let hit;
    if ((hit = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s))) [y, m, d] = [Number(hit[1]), Number(hit[2]), Number(hit[3])];
    else if ((hit = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})$/.exec(s))) [d, m, y] = [Number(hit[1]), Number(hit[2]), Number(hit[3])];
    else if ((hit = /^(\d{1,2})[\s-]([A-Za-z]{3})[a-z]*[\s-](\d{4}|\d{2})$/.exec(s)) && has(MONTHS, hit[2].toLowerCase())) {
      [d, m, y] = [Number(hit[1]), MONTHS[hit[2].toLowerCase()], Number(hit[3])];
    } else return null;
    if (y < 100) y += 2000;
  }
  const iso = `${String(y).padStart(4, '0')}-${pad2(m)}-${pad2(d)}`;
  return gaIsValidDate(iso) ? iso : null;
}

// A cell as text (a Date cell as its day).
const textOf = cell => (cell instanceof Date ? (gaSheetDate(cell) ?? '') : squash(cell));

// An amount cell to paise, with the sentence for one that cannot be read.
function amountOf(cell, where, problems) {
  if (cell == null || cell === '') return 0;
  try {
    const p = gaParseTallyAmount(typeof cell === 'number' ? cell : String(cell));
    if (p < 0) { problems.push(`${where}: a negative amount; put it in the other column instead.`); return 0; }
    return p;
  } catch {
    problems.push(`${where}: "${squash(cell).slice(0, 30)}" isn't an amount.`);
    return 0;
  }
}

// The vouchers of a filled vouchers sheet: { vouchers, problems }. `rows` are arrays of cells (gaCsvRows, or tally.js gaSheetRows for
// an .xlsx). Each voucher is { row_no, source_key: null (the server keys a sheet's vouchers itself), tally_type, number, date,
// narration, reference, party_name: null, lines: [{ ledger_name, debit_paise, credit_paise, bills }], problems, rows: [from, to] }.
export function gaSheetVouchers(rows) {
  const head = gaSheetHeader(rows, 'vouchers');
  if (!head) {
    return { vouchers: [], problems: ['No row of the sheet is a header with Date, Voucher Type and Ledger. Use the vouchers template.'] };
  }
  const c = head.columns;
  const cell = (r, f) => (has(c, f) ? r[c[f]] : null);
  const vouchers = [];
  let open = null;
  const close = () => { if (open) { vouchers.push(open); open = null; } };
  for (let i = head.at + 1; i < rows.length; i += 1) {
    const r = rows[i] ?? [];
    if (!r.some(v => squash(v instanceof Date ? 'x' : v) !== '')) { close(); continue; }
    const sheetRow = i + 1;
    const where = `Row ${sheetRow}`;
    const problems = [];
    const date = gaSheetDate(cell(r, 'date'));
    const dateText = textOf(cell(r, 'date'));
    if (!date) problems.push(`${where}: "${dateText}" isn't a date (write it day first: 03-01-2027).`);
    const type = textOf(cell(r, 'type'));
    const number = textOf(cell(r, 'number'));
    const ledger = textOf(cell(r, 'ledger'));
    if (!ledger) problems.push(`${where}: no ledger.`);
    const debit = amountOf(cell(r, 'debit'), where, problems);
    const credit = amountOf(cell(r, 'credit'), where, problems);
    if (debit > 0 && credit > 0) problems.push(`${where}: both a debit and a credit; a line is one or the other.`);
    if (debit === 0 && credit === 0) problems.push(`${where}: no amount.`);
    const billRef = textOf(cell(r, 'bill_ref'));
    const billTypeText = textOf(cell(r, 'bill_type'));
    const billType = billTypeText ? gaTallyBillType(billTypeText) : billRef ? 'new_ref' : null;
    if (billTypeText && !billType) problems.push(`${where}: Bill Type "${billTypeText}" is New Ref, Agst Ref, Advance or On Account.`);
    const line = {
      ledger_name: ledger, debit_paise: debit, credit_paise: credit,
      bills: billRef || billType === 'on_account'
        ? [{ name: billRef, type: billType, amount_paise: debit || credit, side: debit ? 'dr' : 'cr', due_date: null, credit_days: null }] : [],
    };
    const key = `${date ?? dateText}|${type.toLowerCase()}|${number}`;
    // Same voucher: same date, type and number; with no number, the open voucher of that date and type while it does not balance.
    const sameKey = open && open.key === key;
    const balanced = open && open.lines.reduce((s, l) => s + l.debit_paise - l.credit_paise, 0) === 0 && open.lines.length >= 2;
    if (!(sameKey && (number || !balanced))) {
      close();
      open = { key, row_no: vouchers.length + 1, source_key: null, tally_type: type, number, date, narration: '', reference: '', party_name: null,
        lines: [], problems: [], rows: [sheetRow, sheetRow] };
    }
    open.lines.push(line);
    open.rows[1] = sheetRow;
    open.problems.push(...problems);
    if (!open.narration) open.narration = textOf(cell(r, 'narration'));
    if (!open.reference) open.reference = textOf(cell(r, 'reference'));
  }
  close();
  return { vouchers: vouchers.map(({ key, ...v }) => v), problems: [] };
}

// The masters of a filled masters sheet: { groups, ledgers, problems }, in the shape the Tally reader gives.
export function gaSheetMasters(rows) {
  const head = gaSheetHeader(rows, 'masters');
  if (!head) return { groups: [], ledgers: [], problems: ['No row of the sheet is a header with Kind and Name. Use the masters template.'] };
  const c = head.columns;
  const cell = (r, f) => (has(c, f) ? r[c[f]] : null);
  const groups = [];
  const ledgers = [];
  const problems = [];
  for (let i = head.at + 1; i < rows.length; i += 1) {
    const r = rows[i] ?? [];
    if (!r.some(v => squash(v instanceof Date ? 'x' : v) !== '')) continue;
    const where = `Row ${i + 1}`;
    const kind = textOf(cell(r, 'kind')).toLowerCase();
    const name = textOf(cell(r, 'name'));
    const under = textOf(cell(r, 'under'));
    if (!name) { problems.push(`${where}: no name.`); continue; }
    if (kind === 'group') { groups.push({ row_no: groups.length + 1, name, parent: under }); continue; }
    if (kind !== 'ledger') { problems.push(`${where}: Kind is Group or Ledger, not "${textOf(cell(r, 'kind'))}".`); continue; }
    const rowProblems = [];
    let opening = 0;
    if (has(c, 'opening_dr') || has(c, 'opening_cr')) {
      opening = amountOf(cell(r, 'opening_dr'), where, rowProblems) - amountOf(cell(r, 'opening_cr'), where, rowProblems);
    } else if (has(c, 'opening')) {
      try { opening = gaParseTallyAmount(cell(r, 'opening') == null ? null : (typeof cell(r, 'opening') === 'number' ? cell(r, 'opening') : String(cell(r, 'opening')))); } catch {
        rowProblems.push(`${where}: the opening balance isn't an amount (write it like 1,18,000.00 Dr).`);
      }
    }
    const days = textOf(cell(r, 'credit_days'));
    const billWise = textOf(cell(r, 'bill_wise')).toLowerCase();
    ledgers.push({
      row_no: ledgers.length + 1, name, parent: under,
      gstin: textOf(cell(r, 'gstin')).toUpperCase().replace(/\s+/g, ''),
      pan: textOf(cell(r, 'pan')).toUpperCase().replace(/\s+/g, ''),
      state_name: textOf(cell(r, 'state')),
      gst_registration_type: '',
      bill_wise: billWise === 'yes' || billWise === 'y' ? true : billWise === 'no' || billWise === 'n' ? false : null,
      credit_days: /^\d{1,4}$/.test(days) ? Number(days) : null,
      opening_paise: opening, opening_bills: [], mailing_name: '', address: [], pincode: '', email: '', phone: '', aliases: [],
      problems: rowProblems,
    });
  }
  return { groups, ledgers, problems };
}

// The upload body for what a filled sheet held (POST /general-accounting/migration/imports).
export function gaSheetUploadBody({ bookId, purpose, fileName, read }) {
  const base = { book_id: bookId, source: 'sheet', purpose, file_name: fileName ?? null, company: null, parse_problems: read?.problems ?? [] };
  if (purpose === 'masters') return { ...base, groups: read?.groups ?? [], ledgers: read?.ledgers ?? [], voucher_types: [] };
  return { ...base, vouchers: (read?.vouchers ?? []).map(({ rows, ...v }) => ({ ...v, sheet_rows: rows ?? null })) };
}

// ── The error report ─────────────────────────────────────────────────────────────────────────

const STATUS_WORD = Object.freeze({ ok: 'Ready', error: 'Error', duplicate: 'Duplicate', skipped: 'Skipped', imported: 'Imported' });
export const gaMigrationStatusWord = status => (has(STATUS_WORD, status) ? STATUS_WORD[status] : String(status ?? ''));

// Every staged row's problems as CSV rows, one problem a row: the rows that will not go in first (errors), then duplicates and
// skipped ones, then warnings on rows that will. `rows` are the import view's rows: { row_no, kind, name, voucher_date, tally_type,
// voucher_number, status, problems: [{ level, code, message }] }. `all` adds a row for every staged row without a problem too.
export function gaMigrationErrorRows(rows, { all = false } = {}) {
  const order = { error: 0, duplicate: 1, skipped: 2, ok: 3, imported: 4 };
  const out = [['Row', 'Date', 'Type', 'Number / Name', 'Status', 'Level', 'Code', 'Problem']];
  const sorted = [...(Array.isArray(rows) ? rows : [])].sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || a.row_no - b.row_no);
  for (const r of sorted) {
    const problems = Array.isArray(r.problems) ? r.problems : [];
    const what = r.kind === 'group' || r.kind === 'ledger' ? `${r.kind}: ${r.name ?? ''}` : (r.voucher_number ?? '');
    const type = r.kind === 'group' || r.kind === 'ledger' ? (r.parent_name ? `under ${r.parent_name}` : '') : (r.tally_type ?? '');
    if (!problems.length && all) out.push([r.row_no, r.voucher_date ?? '', type, what, gaMigrationStatusWord(r.status), '', '', '']);
    for (const p of problems) out.push([r.row_no, r.voucher_date ?? '', type, what, gaMigrationStatusWord(r.status), p.level ?? '', p.code ?? '', p.message ?? '']);
  }
  return out;
}
export const gaMigrationErrorCsv = (rows, options) => gaCsvText(gaMigrationErrorRows(rows, options));
