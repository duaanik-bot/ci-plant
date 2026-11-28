// General Accounting — the exports of the Reports, overview and exports slice (S6, design 2026-11-20 §8.6; MASTER §4 rows A, B25, C8):
// every report as CSV and as an Excel workbook (exceljs), headed with the book's letterhead; the audit pack (the general ledger with its
// source references, the vouchers with their approvals, the audit log and the rules in force, one workbook); and the whole book as one
// JSON file (every ga_* row of the book). The print and PDF of a report are the browser's (a print-friendly page with the letterhead),
// and are audited through gaAuditExport as well.
//
// EVERY EXPORT IS AUDITED: the file is built first (reads, through the pool, or in the book export's own snapshot), then ONE audit row
// is written (entity 'report', 'audit_pack' or 'book', action 'export', source 'ui') in a transaction, and only then is the file sent.
// An export whose audit row could not be written is not sent. The route has asked gaRequire, and whether the grant may export (its
// can_export flag), before it calls in here.

import { q, one, tx } from './db.js';
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaIdOf } from './ga-masters.js';
import { gaTrialBalance, gaLedgerStatement, gaJournalRegister, gaSelfApproved } from './ga-reports.js';
import { gaParallelRun } from './ga-import.js';
import {
  gaBalanceSheet, gaCashFlow, gaColumnar, gaExtRange, gaExtChoice, gaGeneralLedger, gaProfitLoss, gaRatios, gaRegister, GA_REGISTERS,
} from './ga-reports-ext.js';
import { gaCashProjection, gaLetterhead, gaTaxAuditExceptions } from './ga-reports-ext-desk.js';
import { gaClosingStockList } from './ga-reports-ext-store.js';
import { gaItemRegisterReport, gaPendingOrdersReport, gaWaitingItemsReport } from './ga-trade-reports.js';
import { gaFromPaise, gaToPaise } from '../../client/src/lib/general-accounting/money.js';
import { GA_TB_FOOT_NOTE } from '../../client/src/lib/general-accounting/tb.js';

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
export const GA_EXPORT_FORMATS = Object.freeze(['csv', 'xlsx']);
export const GA_AUDIT_FORMATS = Object.freeze(['print', 'pdf']);

// ── Sheets ───────────────────────────────────────────────────────────────────────────────────────────────────────
// A sheet is { name, title, columns: [{ key, label, kind }], rows, notes }. A column's kind says how a value is written: text, a date
// ('YYYY-MM-DD'), a number, money (whole paise, written in rupees with two decimals), or drcr (signed paise: the amount, and Dr or Cr
// beside it, as Tally writes a balance). A row may carry _depth (indent), _bold and _heading.

const T = (key, label) => ({ key, label, kind: 'text' });
const D = (key, label) => ({ key, label, kind: 'date' });
const N = (key, label) => ({ key, label, kind: 'number' });
const M = (key, label) => ({ key, label, kind: 'money' });
const DRCR = (key, label) => ({ key, label, kind: 'drcr' });
const sheet = (name, title, columns, rows, notes = []) => ({ name, title, columns, rows, notes });

// A statement's rows (each with depth, kind, label and a figure per column) as sheet rows.
function gaStatementRows(rows, ncols) {
  return rows.map(r => {
    const out = { particulars: r.label, _depth: r.depth ?? 0, _bold: ['group', 'line', 'heading', 'balance', 'total'].includes(r.kind) && (r.depth ?? 0) === 0,
      _heading: r.kind === 'heading', hint: r.hint ?? '' };
    for (let i = 0; i < ncols; i += 1) out[`c${i}`] = r.values?.[i] ?? null;
    return out;
  });
}
const gaValueColumns = (columns, kind = 'money') => columns.map((c, i) => ({ key: `c${i}`, label: c.label, kind }));
const gaTotalRow = (label, values) => ({ particulars: label, _bold: true, _depth: 0, ...Object.fromEntries(values.map((v, i) => [`c${i}`, v])) });

function gaPlSheets(pl) {
  const ncols = pl.columns.length;
  const cols = [T('particulars', 'Particulars'), ...gaValueColumns(pl.columns)];
  const rows = [];
  if (pl.format === 'tally') {
    for (const s of pl.sections) {
      rows.push({ particulars: `${s.label} — Dr`, _heading: true, _bold: true }, ...gaStatementRows(s.dr.rows, ncols), gaTotalRow('Total', s.totals));
      rows.push({ particulars: `${s.label} — Cr`, _heading: true, _bold: true }, ...gaStatementRows(s.cr.rows, ncols), gaTotalRow('Total', s.totals));
      rows.push(gaTotalRow(s.result.label, s.result.values));
    }
  } else {
    for (const s of pl.sections) rows.push({ particulars: s.label, _heading: true, _bold: true }, ...gaStatementRows(s.rows, ncols), gaTotalRow(s.total_label, s.totals));
    for (const r of pl.results) rows.push(gaTotalRow(r.label, r.values));
  }
  if (pl.carried_in) {
    rows.push(gaTotalRow(pl.carried_in.label, pl.carried_in.values));
    rows.push(gaTotalRow(pl.carried_in.with_period.label, pl.carried_in.with_period.values));
  }
  return [sheet('Profit and loss', 'Profit and loss account', cols, rows, [...pl.notes, ...(pl.mapping ? [pl.mapping.note] : [])])];
}

function gaBsSheets(bs) {
  const ncols = bs.columns.length;
  const cols = [T('particulars', 'Particulars'), ...gaValueColumns(bs.columns)];
  const rows = [];
  for (const side of bs.sides) rows.push({ particulars: side.label, _heading: true, _bold: true }, ...gaStatementRows(side.rows, ncols), gaTotalRow(`Total — ${side.label}`, side.totals));
  return [sheet('Balance sheet', 'Balance sheet', cols, rows, [...bs.notes, ...(bs.mapping ? [bs.mapping.note] : [])])];
}

function gaColumnarSheets(c) {
  if (c.report === 'profit-loss') return gaPlSheets(c);
  if (c.report === 'balance-sheet') return gaBsSheets(c);
  const ncols = c.columns.length;
  const cols = [T('particulars', 'Particulars'), ...gaValueColumns(c.columns, 'drcr')];
  const rows = c.sections.flatMap(s => gaStatementRows(s.rows, ncols));
  return [sheet('Trial balance', 'Trial balance by period (closing)', cols, rows, c.notes)];
}

function gaCashFlowSheets(cf) {
  const cols = [T('particulars', 'Particulars'), T('hint', 'Group'), T('class_source', 'Class from'), M('amount', 'Amount')];
  const rows = [{ particulars: 'Cash and bank at the start', amount: cf.opening_paise, _bold: true }];
  if (cf.method === 'indirect') {
    rows.push({ particulars: 'Net profit for the period', amount: cf.net_profit_paise, _bold: true });
    for (const a of cf.adjustments) rows.push({ particulars: `${a.label} (${a.note})`, hint: a.hint, amount: a.amount_paise, _depth: 1 });
  }
  for (const s of cf.sections) {
    if (!s.rows.length && s.key === 'unclassified') continue;
    rows.push({ particulars: s.label, _heading: true, _bold: true });
    for (const r of s.rows) rows.push({ particulars: r.label, hint: r.hint, class_source: r.class_source, amount: r.amount_paise, _depth: 1 });
    rows.push({ particulars: `Net cash from ${s.label.toLowerCase()}`, amount: s.total_paise, _bold: true });
  }
  rows.push({ particulars: 'Net change in cash and bank', amount: cf.net_change_paise, _bold: true });
  rows.push({ particulars: 'Cash and bank at the end', amount: cf.closing_paise, _bold: true });
  return [sheet('Cash flow', `Cash flow statement (${cf.method} method)`, cols, rows, cf.notes)];
}

function gaGlSheets(gl) {
  const cols = [T('ledger', 'Ledger'), T('group', 'Group'), D('date', 'Date'), T('number', 'Number'), T('type', 'Type'), T('against', 'Against'),
    T('narration', 'Narration'), M('debit', 'Debit'), M('credit', 'Credit'), DRCR('balance', 'Balance'), T('source', 'Source')];
  const rows = [];
  for (const l of gl.ledgers) {
    rows.push({ ledger: l.name, group: l.group_name, narration: 'Opening balance', balance: l.opening_paise, _bold: true });
    for (const e of l.entries) {
      rows.push({ ledger: l.name, group: l.group_name, date: e.voucher_date, number: e.number, type: e.voucher_type, against: e.against,
        narration: e.narration ?? '', debit: e.debit_paise || null, credit: e.credit_paise || null, balance: e.balance_paise,
        source: e.source ? `${e.source.type} ${e.source.id ?? e.source.key ?? ''}`.trim() : '' });
    }
    rows.push({ ledger: l.name, group: l.group_name, narration: 'Closing balance', debit: l.debit_paise, credit: l.credit_paise, balance: l.closing_paise, _bold: true });
  }
  return [sheet('General ledger', 'General ledger', cols, rows, gl.truncated ? [`Only the first ${gl.ledgers.reduce((n, l) => n + l.entries.length, 0)} of ${gl.entry_count} entries: narrow the period.`] : [])];
}

function gaRegisterSheets(reg) {
  const cols = [D('date', 'Date'), T('number', 'Number'), T('type', 'Type'), T('party', 'Party'), T('gstin', 'Party GSTIN'), T('reference', 'Reference'),
    M('taxable', 'Taxable value'), M('cgst', 'CGST'), M('sgst', 'SGST'), M('igst', 'IGST'), M('cess', 'Cess'), M('total', 'Voucher total'), T('status', 'Status'),
    T('narration', 'Narration')];
  const rows = reg.vouchers.map(v => ({ date: v.voucher_date, number: v.number, type: v.voucher_type, party: v.party_name ?? '', gstin: v.party_gstin ?? '',
    reference: v.reference ?? '', taxable: v.taxable_paise, cgst: v.cgst_paise, sgst: v.sgst_paise, igst: v.igst_paise, cess: v.cess_paise, total: v.total_paise,
    status: v.reversed ? `Reversed by ${v.reversed_by_number ?? '—'} (not in the totals)` : (v.reversal_of_number ? `Reverses ${v.reversal_of_number}` : 'Posted'),
    narration: v.narration ?? '' }));
  rows.push({ number: 'Total', _bold: true, taxable: reg.totals.taxable_paise, cgst: reg.totals.cgst_paise, sgst: reg.totals.sgst_paise, igst: reg.totals.igst_paise,
    cess: reg.totals.cess_paise, total: reg.totals.total_paise });
  const months = sheet('By month', `${reg.label} by month`, [T('label', 'Month'), N('count', 'Vouchers'), M('taxable', 'Taxable value'), M('tax', 'Tax'), M('total', 'Total')],
    reg.months.map(m => ({ label: m.label, count: m.count, taxable: m.taxable_paise, tax: m.tax_paise, total: m.total_paise })));
  return [sheet(reg.label.slice(0, 31), reg.label, cols, rows, reg.truncated ? ['The register stops at 5,000 vouchers: narrow the period.'] : []), months];
}

function gaRatioSheets(r) {
  const cols = [T('label', 'Ratio'), T('value', 'Value'), T('formula', 'How'), T('part1', 'Figure'), M('amount1', 'Amount'), T('part2', 'Divided by'), M('amount2', 'Amount')];
  const rows = r.ratios.map(x => ({ label: x.label, value: x.value == null ? `— ${x.why}` : `${x.value}${x.unit}`, formula: x.formula,
    part1: x.parts[0]?.label, amount1: x.parts[0]?.paise, part2: x.parts[1]?.label, amount2: x.parts[1]?.paise }));
  return [sheet('Ratios', 'Ratios', cols, rows, r.notes)];
}

function gaExceptionSheets(x) {
  const cols = [T('check', 'Check'), T('status', 'Status'), D('date', 'Date'), T('party', 'Party'), T('number', 'Vouchers'), M('amount', 'Amount'),
    M('limit', 'Limit'), T('detail', 'Detail'), T('rule', 'Rule')];
  const rows = [];
  for (const c of x.checks) {
    const rule = c.rule ? `${c.rule.rule_key} v${c.rule.version}${c.rule.section ? ` · s.${c.rule.section}` : ''} · ${c.rule.confidence ?? ''}` : c.rule_key;
    if (!c.items.length) rows.push({ check: c.title, status: c.status === 'rule_not_active' ? 'Rule not active' : c.status === 'needs_data' ? c.message : 'No exceptions', rule, _bold: true });
    for (const i of c.items) rows.push({ check: c.title, status: 'Exception', date: i.date, party: i.party, number: i.number ?? i.reference ?? '', amount: i.amount_paise,
      limit: i.limit_paise ?? null, detail: i.detail ?? '', rule });
  }
  return [sheet('Tax-audit exceptions', 'Tax-audit exception reports', cols, rows, x.notes)];
}

function gaProjectionSheets(p) {
  const cols = [T('label', 'Period'), D('from', 'From'), D('to', 'To'), M('receipts', 'Bills to receive'), M('payments', 'Bills to pay'),
    M('rin', 'Recurring in'), M('rout', 'Recurring out'), M('net', 'Net'), M('closing', 'Cash and bank after')];
  const rows = [{ label: 'Cash and bank at the start', closing: p.opening_paise, _bold: true },
    ...p.buckets.map(b => ({ label: b.label, from: b.from, to: b.to, receipts: b.receipts_paise, payments: b.payments_paise, rin: b.recurring_in_paise,
      rout: b.recurring_out_paise, net: b.net_paise, closing: b.closing_paise }))];
  const items = sheet('Items', 'What each period expects', [T('period', 'Period'), T('kind', 'Kind'), T('label', 'Item'), D('due', 'Due'), M('amount', 'Amount')],
    p.buckets.flatMap(b => b.items.map(i => ({ period: b.label, kind: i.kind, label: i.label, due: i.due_date, amount: i.amount_paise }))));
  return [sheet('Projection', 'Cash-flow projection', cols, rows, p.notes), items];
}

function gaTbSheets(tb) {
  const cols = [T('particulars', 'Particulars'), DRCR('opening', 'Opening'), M('debit', 'Debit'), M('credit', 'Credit'), DRCR('closing', 'Closing')];
  const ledgersOf = new Map();
  for (const l of tb.ledgers) { if (!ledgersOf.has(l.group_id)) ledgersOf.set(l.group_id, []); ledgersOf.get(l.group_id).push(l); }
  const rows = [];
  for (const g of tb.groups) {
    const own = ledgersOf.get(g.id) ?? [];
    if (!own.length && !g.opening_paise && !g.debit_paise && !g.credit_paise && !g.closing_paise) continue;
    rows.push({ particulars: g.name, _depth: g.depth, _bold: true, opening: g.opening_paise, debit: g.debit_paise, credit: g.credit_paise, closing: g.closing_paise });
    for (const l of own) rows.push({ particulars: l.name, _depth: g.depth + 1, opening: l.opening_paise, debit: l.debit_paise, credit: l.credit_paise, closing: l.closing_paise });
  }
  rows.push({ particulars: 'Total (each ledger on its own side)', _bold: true, debit: tb.totals.debit, credit: tb.totals.credit });
  rows.push({ particulars: 'Opening Dr / Cr', debit: tb.totals.opening_dr, credit: tb.totals.opening_cr });
  rows.push({ particulars: 'Closing Dr / Cr', debit: tb.totals.closing_dr, credit: tb.totals.closing_cr });
  // The cards' own note (ruling R57): the totals add up each ledger's balance on its own side, so they can exceed the group rows.
  return [sheet('Trial balance', 'Trial balance', cols, rows, [GA_TB_FOOT_NOTE])];
}

function gaStatementSheets(s) {
  const cols = [D('date', 'Date'), T('number', 'Number'), T('type', 'Type'), T('against', 'Against'), T('narration', 'Narration'), M('debit', 'Debit'),
    M('credit', 'Credit'), DRCR('balance', 'Balance')];
  const rows = [{ narration: 'Opening balance', balance: s.opening_paise, _bold: true },
    ...s.entries.map(e => ({ date: e.voucher_date, number: e.number, type: e.voucher_type, against: e.against, narration: e.narration ?? '',
      debit: e.debit_paise || null, credit: e.credit_paise || null, balance: e.balance_paise })),
    { narration: 'Closing balance', debit: s.total_debit_paise, credit: s.total_credit_paise, balance: s.closing_paise, _bold: true }];
  return [sheet('Ledger', `Ledger: ${s.ledger.name}`, cols, rows, [`Group: ${s.ledger.group_name}`])];
}

function gaJournalSheets(j, title) {
  const cols = [D('date', 'Date'), T('number', 'Number'), T('type', 'Type'), T('narration', 'Narration'), T('ledger', 'Ledger'), M('debit', 'Debit'), M('credit', 'Credit'), M('total', 'Voucher total')];
  const rows = [];
  for (const v of j.vouchers) {
    if (!v.lines) { rows.push({ date: v.voucher_date, number: v.number, type: v.voucher_type, narration: v.narration ?? '', total: v.total_paise }); continue; }
    v.lines.forEach((l, i) => rows.push({ date: i === 0 ? v.voucher_date : '', number: i === 0 ? v.number : '', type: i === 0 ? v.voucher_type : '',
      narration: i === 0 ? (v.narration ?? '') : '', ledger: l.ledger_name, debit: l.debit_paise || null, credit: l.credit_paise || null, total: i === 0 ? v.total_paise : null }));
  }
  return [sheet(title.slice(0, 31), title, cols, rows)];
}

function gaParallelSheets(p) {
  const cols = [T('ledger', 'Ledger'), T('tally', 'Tally name'), DRCR('tally_closing', 'Tally closing'), DRCR('ga_closing', 'General Accounting closing'), M('difference', 'Difference (Tally minus General Accounting)')];
  const rows = p.rows.map(r => ({ ledger: r.ledger_name, tally: r.tally_name ?? 'Not in the Tally file', tally_closing: r.tally_closing_paise, ga_closing: r.ga_closing_paise, difference: r.difference_paise }));
  const unmatched = sheet('Not matched', 'Tally rows with no General Accounting ledger', [T('tally', 'Tally name'), DRCR('closing', 'Tally closing')],
    p.unmatched.map(u => ({ tally: u.tally_name, closing: u.tally_closing_paise })));
  return [sheet('Parallel run', `Parallel run as at ${p.import.as_at}`, cols, rows), unmatched];
}

function gaClosingSheets(c) {
  const cols = [D('as_on', 'As at'), T('stock', 'Stock ledger'), M('entered', 'Entered'), M('books', 'In the books now'), M('difference', 'Difference')];
  const entries = sheet('Entries', 'Closing stock entries', [D('as_on', 'As at'), M('amount', 'Value entered'), M('balance', 'Books then'), M('adjustment', 'Journal'),
    T('voucher', 'Voucher'), T('status', 'Status'), T('basis', 'Basis'), T('by', 'Entered by')],
  c.entries.map(e => ({ as_on: e.as_on, amount: e.amount_paise, balance: e.book_balance_paise, adjustment: e.adjustment_paise, voucher: e.voucher_number ?? (e.voucher_id ? `draft ${e.voucher_id}` : 'none needed'),
    status: e.voucher_status ?? '', basis: e.basis ?? '', by: e.created_by ?? '' })));
  return [sheet('Closing stock', 'Closing stock', cols, c.days.map(d => ({ as_on: d.as_on, stock: d.stock_ledger_name, entered: d.entered_paise, books: d.in_books_paise, difference: d.difference_paise }))), entries];
}

// Own invoicing's reports (ga-trade-reports.js): quantities in thousandths are written as numbers of units.
const e3 = v => (v == null ? null : v / 1000);
function gaPendingSheets(p) {
  const cols = [T('order', 'Order'), D('order_date', 'Order date'), T('party', 'Party'), T('item', 'Item'), T('code', 'Code'), N('ordered', 'Ordered'),
    N('billed', 'Billed'), N('drafts', 'On drafts'), N('closed', 'Closed short'), N('pending', 'Pending'), N('rate', 'Rate'), M('value', 'Pending value'),
    D('due', 'Due'), N('late', 'Days overdue')];
  const rows = p.rows.map(r => ({ order: r.order_no, order_date: r.order_date, party: r.party_name, item: r.item_name, code: r.item_code ?? '', ordered: e3(r.ordered_e3),
    billed: e3(r.billed_e3), drafts: e3(r.drafts_e3), closed: e3(r.closed_e3), pending: e3(r.pending_e3), rate: r.rate, value: r.pending_value_paise, due: r.due_date,
    late: r.days_overdue }));
  rows.push({ order: 'Total', value: p.totals.pending_value_paise, _bold: true });
  return [sheet('Pending orders', `Pending sales orders as on ${p.as_on}`, cols, rows)];
}
function gaItemRegisterSheets(x) {
  const title = `${x.side === 'sales' ? 'Item-wise sales register' : 'Item-wise purchase register'}${x.by === 'line' ? '' : `, by ${x.by}`}`;
  const heads = [M('taxable', 'Taxable value'), M('cgst', 'CGST'), M('sgst', 'SGST'), M('igst', 'IGST'), M('cess', 'Cess'), M('total', 'Total')];
  const money = r => ({ taxable: r.taxable_paise, cgst: r.cgst_paise, sgst: r.sgst_paise, igst: r.igst_paise, cess: r.cess_paise, total: r.total_paise });
  const total = { ...money(x.totals), _bold: true };
  if (x.by === 'line') {
    const cols = [D('date', 'Date'), T('number', 'Number'), T('party', 'Party'), T('name', 'Item or ledger'), T('ledger', 'Ledger'), N('qty', 'Qty'), T('unit', 'Unit'),
      N('rate', 'Rate'), ...heads];
    const rows = x.rows.map(r => ({ date: r.date, number: r.number, party: r.party_name, name: r.name, ledger: r.ledger_name ?? '', qty: r.qty, unit: r.unit ?? '', rate: r.rate,
      ...money(r) }));
    return [sheet('Register', title, cols, [...rows, { date: null, number: 'Total', ...total }])];
  }
  const cols = [T('label', x.by === 'item' ? 'Item' : x.by === 'party' ? 'Party' : 'Month'), N('qty', 'Qty'), T('unit', 'Unit'), ...heads, N('lines', 'Lines')];
  const rows = x.rows.map(r => ({ label: r.label, qty: e3(r.qty_e3), unit: r.unit ?? '', ...money(r), lines: r.lines }));
  return [sheet('Register', title, cols, [...rows, { label: 'Total', lines: x.totals.lines, ...total }])];
}
function gaWaitingSheets(w) {
  const cols = [D('date', 'Date'), T('number', 'Number'), T('status', 'Status'), T('party', 'Party'), T('description', 'Description'), T('ledger', 'Ledger'),
    T('hsn', 'HSN/SAC'), N('qty', 'Qty'), T('unit', 'Unit'), N('rate', 'Rate'), M('taxable', 'Taxable value')];
  return [sheet('Waiting for the ERP', 'Items waiting for the ERP', cols, w.rows.map(r => ({ date: r.date, number: r.number ?? 'draft', status: r.status, party: r.party_name,
    description: r.description ?? '', ledger: r.ledger_name ?? '', hsn: r.hsn_sac ?? '', qty: r.qty, unit: r.unit ?? '', rate: r.rate, taxable: r.taxable_paise })))];
}

// The reports an export can be made of: how each is read (the same functions the screens' GETs answer from, with the same query) and
// how its sheets are laid out. A ledger statement or a parallel run names its own ledger or import, which must be of the export's book.
const gaPeriodOf = p => {
  const r = gaExtRange(p.from, p.to);
  return r.from ? `${r.from} to ${r.to}` : `as at ${r.to}`;
};
export const GA_EXPORT_REPORTS = Object.freeze({
  'trial-balance': { title: 'Trial balance', run: (b, p) => gaTrialBalance(b, { from: p.from, to: p.to, all: p.all === '1' || p.all === true }), sheets: gaTbSheets, period: gaPeriodOf },
  ledger: {
    title: 'Ledger statement',
    run: async (b, p) => {
      const id = gaIdOf(p.ledger);
      const row = id == null ? null : await one('SELECT book_id FROM ga_ledgers WHERE id = $1', [id]);
      if (!row || row.book_id !== b) throw gaError(404, 'GA_NOT_FOUND', "That ledger isn't one of this book's.");
      return gaLedgerStatement(id, { from: p.from, to: p.to });
    },
    sheets: gaStatementSheets, period: gaPeriodOf,
  },
  'journal-register': { title: 'Journal register', run: (b, p) => gaJournalRegister(b, { from: p.from, to: p.to, type: p.type }), sheets: j => gaJournalSheets(j, 'Journal register'), period: gaPeriodOf },
  'self-approved': { title: 'Self-approved vouchers', run: (b, p) => gaSelfApproved(b, { from: p.from, to: p.to }), sheets: j => gaJournalSheets(j, 'Self-approved vouchers'), period: gaPeriodOf },
  'parallel-run': {
    title: 'Parallel run',
    run: async (b, p) => {
      const id = gaIdOf(p.import);
      const row = id == null ? null : await one('SELECT book_id FROM ga_imports WHERE id = $1', [id]);
      if (!row || row.book_id !== b) throw gaError(404, 'GA_NOT_FOUND', "That import isn't one of this book's.");
      return gaParallelRun(id);
    },
    sheets: gaParallelSheets, period: () => '',
  },
  'profit-loss': { title: 'Profit and loss', run: (b, p) => gaProfitLoss(b, p), sheets: gaPlSheets, period: gaPeriodOf },
  'balance-sheet': { title: 'Balance sheet', run: (b, p) => gaBalanceSheet(b, p), sheets: gaBsSheets, period: p => `as at ${gaExtRange(null, p.to).to}` },
  'cash-flow': { title: 'Cash flow', run: (b, p) => gaCashFlow(b, p), sheets: gaCashFlowSheets, period: gaPeriodOf },
  'general-ledger': { title: 'General ledger', run: (b, p) => gaGeneralLedger(b, p), sheets: gaGlSheets, period: gaPeriodOf },
  register: { title: 'Register', run: (b, p) => gaRegister(b, p), sheets: gaRegisterSheets, period: gaPeriodOf },
  ratios: { title: 'Ratios', run: (b, p) => gaRatios(b, p), sheets: gaRatioSheets, period: gaPeriodOf },
  columnar: { title: 'Columnar', run: (b, p) => gaColumnar(b, p), sheets: gaColumnarSheets, period: p => (p.mode === 'monthly' ? `${p.from} to ${p.to}, by month` : 'by period') },
  exceptions: { title: 'Tax-audit exceptions', run: (b, p) => gaTaxAuditExceptions(b, p), sheets: gaExceptionSheets, period: gaPeriodOf },
  'cash-projection': { title: 'Cash-flow projection', run: (b, p) => gaCashProjection(b, p), sheets: gaProjectionSheets, period: p => `from ${p.from ?? 'today'}` },
  'closing-stock': { title: 'Closing stock', run: b => gaClosingStockList(b), sheets: gaClosingSheets, period: () => '' },
  // own invoicing (plan 2026-11-23 Task 17)
  pending_orders: {
    title: 'Pending sales orders',
    run: (b, p) => gaPendingOrdersReport(b, { party: p.party, item: p.item, overdue: p.overdue === '1' || p.overdue === true, asOn: p.as_on }),
    sheets: gaPendingSheets, period: p => `as on ${p.as_on || 'today'}`,
  },
  item_register: {
    title: 'Item-wise register', run: (b, p) => gaItemRegisterReport(b, { side: p.side, from: p.from, to: p.to, by: p.by }), sheets: gaItemRegisterSheets,
    period: p => `${p.from} to ${p.to}`,
  },
  waiting_items: { title: 'Items waiting for the ERP', run: (b, p) => gaWaitingItemsReport(b, { from: p.from, to: p.to }), sheets: gaWaitingSheets, period: p => `${p.from} to ${p.to}` },
});

// ── Writing the files ────────────────────────────────────────────────────────────────────────────────────────────

const gaDrCr = paise => (paise > 0 ? 'Dr' : paise < 0 ? 'Cr' : '');
// A text cell a spreadsheet would read as a formula (=, +, -, @ first) is written with an apostrophe in front (CSV injection).
const gaSafeText = value => {
  const text = value == null ? '' : String(value);
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
};

// The columns as written: a drcr column becomes two, the amount and its side.
const gaWrittenColumns = columns => columns.flatMap(c => (c.kind === 'drcr'
  ? [{ ...c, kind: 'money_abs' }, { key: `${c.key}__side`, label: `${c.label} Dr/Cr`, kind: 'side', of: c.key }] : [c]));

function gaCellValue(col, row) {
  if (col.kind === 'side') return gaDrCr(row[col.of] ?? 0);
  const v = row[col.key];
  if (v == null || v === '') return null;
  if (col.kind === 'money') return Number.isSafeInteger(v) ? v : null;
  if (col.kind === 'money_abs') return Number.isSafeInteger(v) ? Math.abs(v) : null;
  if (col.kind === 'number') return typeof v === 'number' ? v : Number(v);
  return v;
}

const gaCsvField = text => (/[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);

// CSV: the letterhead and the title above each table, a blank line between sheets. Money in rupees with two decimals and no grouping,
// so a spreadsheet reads it as a number. UTF-8 with a byte-order mark, so Excel reads ₹ and the dashes.
export function gaCsv(sheets, head) {
  const lines = [];
  for (const line of head) lines.push(gaCsvField(gaSafeText(line)));
  for (const s of sheets) {
    lines.push('', gaCsvField(gaSafeText(s.title)));
    const cols = gaWrittenColumns(s.columns);
    lines.push(cols.map(c => gaCsvField(gaSafeText(c.label))).join(','));
    for (const row of s.rows) {
      lines.push(cols.map(c => {
        const v = gaCellValue(c, row);
        if (v == null) return '';
        if (c.kind === 'money' || c.kind === 'money_abs') return gaFromPaise(v);
        if (c.kind === 'number') return String(v);
        const text = c.key === 'particulars' && row._depth ? `${'  '.repeat(row._depth)}${v}` : String(v);
        return gaCsvField(gaSafeText(text));
      }).join(','));
    }
    for (const note of s.notes ?? []) lines.push(gaCsvField(gaSafeText(`Note: ${note}`)));
  }
  return `﻿${lines.join('\r\n')}\r\n`;
}

// An Excel workbook (exceljs, loaded on use): one worksheet per sheet, each with the letterhead rows on top, a bold header row frozen
// under them, money as numbers in rupees with two decimals, group rows bold and indented by depth, and the notes below.
export async function gaXlsx(sheets, head, { creator = 'General Accounting' } = {}) {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  wb.creator = creator;
  wb.created = new Date();
  const used = new Set();
  for (const s of sheets) {
    let name = String(s.name || 'Sheet').replace(/[\\/?*[\]:]/g, ' ').slice(0, 31) || 'Sheet';
    for (let n = 2; used.has(name.toLowerCase()); n += 1) name = `${name.slice(0, 28)} ${n}`;
    used.add(name.toLowerCase());
    const ws = wb.addWorksheet(name);
    const cols = gaWrittenColumns(s.columns);
    head.forEach((line, i) => {
      const r = ws.addRow([line]);
      r.font = i === 0 ? { bold: true, size: 14 } : { size: 10, color: { argb: 'FF555555' } };
    });
    const title = ws.addRow([s.title]);
    title.font = { bold: true, size: 12 };
    ws.addRow([]);
    const header = ws.addRow(cols.map(c => c.label));
    header.font = { bold: true };
    header.eachCell(cell => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF4FB' } }; cell.border = { bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } } }; });
    ws.views = [{ state: 'frozen', ySplit: header.number }];
    for (const row of s.rows) {
      const values = cols.map(c => {
        const v = gaCellValue(c, row);
        if (v == null) return null;
        if (c.kind === 'money' || c.kind === 'money_abs') return Number(gaFromPaise(v));
        return c.kind === 'number' ? v : (typeof v === 'string' ? gaSafeText(v) : v);
      });
      const r = ws.addRow(values);
      if (row._bold || row._heading) r.font = { bold: true };
      if (row._heading) r.eachCell(cell => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFD' } }; });
      if (row._depth) r.getCell(1).alignment = { indent: Math.min(row._depth, 10) };
      cols.forEach((c, i) => { if (c.kind === 'money' || c.kind === 'money_abs') r.getCell(i + 1).numFmt = '#,##0.00;-#,##0.00'; });
    }
    for (const note of s.notes ?? []) {
      const r = ws.addRow([`Note: ${note}`]);
      r.font = { italic: true, size: 9, color: { argb: 'FF666666' } };
    }
    cols.forEach((c, i) => {
      const longest = Math.max(String(c.label).length, ...s.rows.slice(0, 500).map(r => {
        const v = gaCellValue(c, r);
        return v == null ? 0 : (c.kind === 'money' || c.kind === 'money_abs' ? 14 : String(v).length + (i === 0 ? (r._depth ?? 0) * 2 : 0));
      }));
      ws.getColumn(i + 1).width = Math.min(Math.max(longest + 2, 8), 60);
    });
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// The lines on top of every file: the letterhead (legal name, address, GSTIN), the report and its period, when and by whom.
const gaIst = () => new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
export function gaFileHead(letterhead, title, period, who) {
  const address = [letterhead.address, letterhead.city && !String(letterhead.address ?? '').includes(letterhead.city) ? letterhead.city : null].filter(Boolean).join(', ');
  return [
    letterhead.legal_name || letterhead.name,
    [address, letterhead.gstin ? `GSTIN ${letterhead.gstin}` : null, letterhead.pan ? `PAN ${letterhead.pan}` : null].filter(Boolean).join(' · '),
    `${title}${period ? ` — ${period}` : ''}`,
    `Generated ${gaIst()} IST by ${who} · General Accounting (${letterhead.code})`,
  ].filter(Boolean);
}

const gaSlug = text => String(text).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'report';

// ── Audit ────────────────────────────────────────────────────────────────────────────────────────────────────────

// What an export's audit row keeps of its query: the report's own fields, as text, and nothing else (no token, nothing the browser
// added).
const GA_PARAM_KEYS = ['from', 'to', 'format', 'compare', 'dim', 'ledger', 'type', 'kind', 'method', 'suggest', 'report', 'cols', 'mode', 'template',
  'import', 'all', 'bucket', 'periods', 'layout', 'detail', 'on'];
export function gaExportParams(params) {
  const out = {};
  for (const key of GA_PARAM_KEYS) {
    const v = params?.[key];
    if (v !== undefined && v !== null && v !== '') out[key] = String(v).slice(0, 200);
  }
  return out;
}

// ONE audit row for an export, in its own transaction: entity, the report, the format, the query, the rows and the file.
export async function gaAuditExport({ bookId, actor, entity = 'report', report, format, params, rows, file }) {
  await tx(qc => gaAudit(qc, {
    bookId, entity, action: 'export', userId: actor.id, userName: actor.name, source: 'ui',
    after: { report, format, params: gaExportParams(params), rows: rows ?? null, file: file ?? null },
  }));
}

// A report as a file: read it, lay it out, write it, audit it. Answers { name, mime, body, rows }.
export async function gaExportReport(bookId, { report, format, params = {} }, actor) {
  if (typeof report !== 'string' || !Object.prototype.hasOwnProperty.call(GA_EXPORT_REPORTS, report)) {
    throw gaBad(`report must be one of: ${Object.keys(GA_EXPORT_REPORTS).join(', ')}.`, 'report');
  }
  const fmt = gaExtChoice(format, GA_EXPORT_FORMATS, 'format', 'xlsx');
  if (params === null || typeof params !== 'object' || Array.isArray(params)) throw gaBad('params is the report\'s query, as an object.', 'params');
  const spec = GA_EXPORT_REPORTS[report];
  const data = await spec.run(bookId, params);
  const sheets = spec.sheets(data);
  const letterhead = await gaLetterhead(bookId);
  const title = report === 'register' ? (GA_REGISTERS[params.kind]?.label ?? 'Register') : spec.title;
  const head = gaFileHead(letterhead, title, spec.period(params), actor.name);
  const rows = sheets.reduce((n, s) => n + s.rows.length, 0);
  const name = `${letterhead.code}-${gaSlug(title)}-${new Date().toISOString().slice(0, 10)}.${fmt}`;
  const body = fmt === 'csv' ? Buffer.from(gaCsv(sheets, head), 'utf8') : await gaXlsx(sheets, head, { creator: actor.name });
  await gaAuditExport({ bookId, actor, report, format: fmt, params, rows, file: name });
  return { name, mime: fmt === 'csv' ? 'text/csv; charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', body, rows };
}

// ── The audit pack ───────────────────────────────────────────────────────────────────────────────────────────────

// The audit pack of [from, to] (design §8.6): one workbook for the auditor. Read me (what is in it, the book, the period, who took it);
// General ledger (every posted line with its voucher, its source document reference and its reversal links); Vouchers (every voucher
// of the period that is not discarded, with who made, submitted, approved and posted it, and when; self-approved flagged); Approvals
// (the voucher history: submit, approve, reject, post, reverse); Audit log (every row of the period, with its source); Rules in force
// (the tax rules active on `to`, the approval rules, the months and their locks, the posting rules, the statement mappings); and the
// Trial balance as at `to`.
export async function gaAuditPack(bookId, { from, to } = {}, actor) {
  const range = gaExtRange(from, to, { needFrom: true });
  const letterhead = await gaLetterhead(bookId);
  const gl = await q(
    `SELECT v.voucher_date, v.number, v.voucher_type, v.status, l.name AS ledger, g.name AS group_name, ln.line_no, ln.debit, ln.credit,
            COALESCE(ln.narration, v.narration) AS narration, v.reference, v.source_type, v.source_id, v.source_key,
            ro.number AS reverses, rb.number AS reversed_by, v.id AS voucher_id,
            (SELECT COUNT(*)::int FROM ga_links k WHERE k.entity = 'voucher' AND k.entity_id = v.id) AS documents
       FROM ga_voucher_lines ln
       JOIN ga_vouchers v ON v.id = ln.voucher_id
       JOIN ga_ledgers l ON l.id = ln.ledger_id
       JOIN ga_groups g ON g.id = l.group_id AND g.book_id = l.book_id
       LEFT JOIN ga_vouchers ro ON ro.id = v.reversal_of_id
       LEFT JOIN ga_vouchers rb ON rb.id = v.reversed_by_id
      WHERE v.book_id = $1 AND v.status = 'posted' AND v.voucher_date >= $2::text AND v.voucher_date <= $3::text
      ORDER BY v.voucher_date, v.posted_at, v.id, ln.line_no`, [bookId, range.from, range.to]);
  const vouchers = await q(
    `SELECT v.id, v.voucher_date, v.number, v.voucher_type, v.status, v.total, v.narration, v.reference, v.source_type, v.source_id, v.source_key,
            v.created_by, v.created_at, v.submitted_by, v.submitted_at, v.approved_by, v.approved_at, v.self_approved, v.posted_by, v.posted_at,
            v.last_rejected_by, v.last_rejected_at, v.last_reject_reason, ro.number AS reverses, rb.number AS reversed_by, rp.number AS replaces
       FROM ga_vouchers v
       LEFT JOIN ga_vouchers ro ON ro.id = v.reversal_of_id
       LEFT JOIN ga_vouchers rb ON rb.id = v.reversed_by_id
       LEFT JOIN ga_vouchers rp ON rp.id = v.replaces_voucher_id
      WHERE v.book_id = $1 AND v.status <> 'discarded' AND v.voucher_date >= $2::text AND v.voucher_date <= $3::text
      ORDER BY v.voucher_date, v.id`, [bookId, range.from, range.to]);
  const history = await q(
    `SELECT a.at, v.number, a.entity_id AS voucher_id, a.action, a.user_name, a.reason, a.source
       FROM ga_audit_log a JOIN ga_vouchers v ON v.id = a.entity_id
      WHERE a.book_id = $1 AND a.entity = 'voucher' AND v.book_id = $1 AND v.voucher_date >= $2::text AND v.voucher_date <= $3::text
      ORDER BY a.at, a.id`, [bookId, range.from, range.to]);
  const log = await q(
    `SELECT a.id, a.at, a.user_name, a.entity, a.entity_id, a.action, a.reason, a.source
       FROM ga_audit_log a
      WHERE a.book_id = $1 AND a.at >= ($2::timestamp AT TIME ZONE 'Asia/Kolkata') AND a.at < (($3::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
      ORDER BY a.at, a.id`, [bookId, range.from, range.to]);
  const taxRules = await q(
    `SELECT rule_key, version, title, area, effective_from, effective_to, confidence, source_title, source_url, reviewed_by, reviewed_at
       FROM ga_tax_rules WHERE book_id = $1 AND status = 'active' AND effective_from <= $2::text AND (effective_to IS NULL OR effective_to >= $2::text)
      ORDER BY rule_key, version DESC`, [bookId, range.to]);
  const approval = await q('SELECT rule_key, mode, limit_amount, updated_by, updated_at FROM ga_approval_rules WHERE book_id = $1 ORDER BY rule_key', [bookId]);
  const months = await q(
    `SELECT p.label, p.start_date, p.end_date, p.status, p.status_changed_by, p.status_changed_at FROM ga_periods p
      WHERE p.book_id = $1 AND p.end_date >= $2::text AND p.start_date <= $3::text ORDER BY p.start_date`, [bookId, range.from, range.to]);
  const posting = await q('SELECT source_type, name, enabled, mode, auto_limit, version, needs_confirmation, updated_by, updated_at FROM ga_posting_rules WHERE book_id = $1 ORDER BY source_type', [bookId]);
  const mappings = await q('SELECT template, status, version, confirmed_by, confirmed_at, confirm_note FROM ga_report_mappings WHERE book_id = $1 ORDER BY template', [bookId]);
  const tb = await gaTrialBalance(bookId, { from: range.from, to: range.to });

  const at = t => (t ? new Date(t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '');
  const sheets = [
    sheet('Read me', 'Audit pack', [T('item', 'Item'), T('value', 'Value')], [
      { item: 'Book', value: `${letterhead.legal_name} (${letterhead.code})` },
      { item: 'Period', value: `${range.from} to ${range.to}` },
      { item: 'Taken by', value: actor.name },
      { item: 'General ledger', value: `${gl.length} posted lines, each with its voucher, its source document and its reversal links` },
      { item: 'Vouchers', value: `${vouchers.length} vouchers dated in the period (discarded drafts left out), with who made, submitted, approved and posted each` },
      { item: 'Approvals', value: `${history.length} history rows of those vouchers` },
      { item: 'Audit log', value: `${log.length} rows written in the period (IST days), with their source` },
      { item: 'Rules in force', value: `${taxRules.length} tax rules active on ${range.to}, the approval rules, the months, the posting rules and the statement mappings` },
      { item: 'Read with', value: 'Money is in rupees. A posted voucher is never edited: it is reversed, and both stay in the books.' },
    ]),
    sheet('General ledger', 'General ledger with source references', [D('date', 'Date'), T('number', 'Voucher'), T('type', 'Type'), T('ledger', 'Ledger'), T('group', 'Group'),
      M('debit', 'Debit'), M('credit', 'Credit'), T('narration', 'Narration'), T('reference', 'Reference'), T('source', 'Source document'), T('reverses', 'Reverses'),
      T('reversed_by', 'Reversed by'), N('documents', 'Files attached')],
    gl.map(r => ({ date: r.voucher_date, number: r.number, type: r.voucher_type, ledger: r.ledger, group: r.group_name, debit: gaToPaise(r.debit) || null,
      credit: gaToPaise(r.credit) || null, narration: r.narration ?? '', reference: r.reference ?? '',
      source: r.source_type ? `${r.source_type} ${r.source_id ?? r.source_key ?? ''}`.trim() : 'keyed in General Accounting', reverses: r.reverses ?? '',
      reversed_by: r.reversed_by ?? '', documents: r.documents }))),
    sheet('Vouchers', 'Vouchers with their approvals', [D('date', 'Date'), T('number', 'Number'), T('type', 'Type'), T('status', 'Status'), M('total', 'Total'),
      T('made', 'Made by'), T('made_at', 'Made at'), T('submitted', 'Submitted by'), T('submitted_at', 'Submitted at'), T('approved', 'Approved by'),
      T('approved_at', 'Approved at'), T('self', 'Self-approved'), T('posted', 'Posted by'), T('posted_at', 'Posted at'), T('rejected', 'Last sent back'),
      T('reverses', 'Reverses'), T('reversed_by', 'Reversed by'), T('replaces', 'Re-enters'), T('source', 'Source document'), T('narration', 'Narration')],
    vouchers.map(v => ({ date: v.voucher_date, number: v.number ?? `draft ${v.id}`, type: v.voucher_type, status: v.status, total: gaToPaise(v.total),
      made: v.created_by ?? '', made_at: at(v.created_at), submitted: v.submitted_by ?? '', submitted_at: at(v.submitted_at), approved: v.approved_by ?? '',
      approved_at: at(v.approved_at), self: v.self_approved ? 'Yes' : '', posted: v.posted_by ?? '', posted_at: at(v.posted_at),
      rejected: v.last_rejected_by ? `${v.last_rejected_by}, ${at(v.last_rejected_at)}: ${v.last_reject_reason ?? ''}` : '',
      reverses: v.reverses ?? '', reversed_by: v.reversed_by ?? '', replaces: v.replaces ?? '',
      source: v.source_type ? `${v.source_type} ${v.source_id ?? v.source_key ?? ''}`.trim() : '', narration: v.narration ?? '' }))),
    sheet('Approvals', 'Voucher history', [T('at', 'When (IST)'), T('number', 'Voucher'), T('action', 'Action'), T('user', 'By'), T('reason', 'Reason'), T('source', 'Source')],
      history.map(h => ({ at: at(h.at), number: h.number ?? `draft ${h.voucher_id}`, action: h.action, user: h.user_name, reason: h.reason ?? '', source: h.source }))),
    sheet('Audit log', 'Audit log', [N('id', 'Row'), T('at', 'When (IST)'), T('user', 'By'), T('entity', 'Record'), N('entity_id', 'Record id'), T('action', 'Action'),
      T('reason', 'Reason'), T('source', 'Source')],
    log.map(a => ({ id: Number(a.id), at: at(a.at), user: a.user_name, entity: a.entity, entity_id: a.entity_id, action: a.action, reason: a.reason ?? '', source: a.source }))),
    sheet('Rules in force', 'Rules in force', [T('kind', 'Kind'), T('key', 'Rule'), T('detail', 'Detail'), T('window', 'In force'), T('source', 'Source'), T('who', 'Reviewed / set by')], [
      ...taxRules.map(r => ({ kind: `Tax rule (${r.area})`, key: `${r.rule_key} v${r.version}`, detail: r.title, window: `${r.effective_from} → ${r.effective_to ?? 'open'}`,
        source: [r.source_title, r.source_url, r.confidence].filter(Boolean).join(' · '), who: r.reviewed_by ? `${r.reviewed_by}, ${at(r.reviewed_at)}` : '' })),
      ...approval.map(r => ({ kind: 'Approval rule', key: r.rule_key, detail: r.mode === 'above_limit' ? `above ₹${gaFromPaise(gaToPaise(r.limit_amount))}` : r.mode,
        window: '', source: '', who: r.updated_by ? `${r.updated_by}, ${at(r.updated_at)}` : '' })),
      ...months.map(m => ({ kind: 'Month', key: m.label, detail: m.status, window: `${m.start_date} → ${m.end_date}`, source: '',
        who: m.status_changed_by ? `${m.status_changed_by}, ${at(m.status_changed_at)}` : '' })),
      ...posting.map(p => ({ kind: 'Posting rule', key: p.source_type, detail: `${p.name}: ${p.enabled ? p.mode : 'off'}${p.auto_limit != null ? `, auto up to ₹${gaFromPaise(gaToPaise(p.auto_limit))}` : ''}${p.needs_confirmation ? ' (needs confirmation)' : ''}`,
        window: `version ${p.version}`, source: '', who: p.updated_by ? `${p.updated_by}, ${at(p.updated_at)}` : '' })),
      ...mappings.map(m => ({ kind: 'Statement mapping', key: m.template, detail: `${m.status}, version ${m.version}`, window: '', source: m.confirm_note ?? '',
        who: m.confirmed_by ? `${m.confirmed_by}, ${at(m.confirmed_at)}` : '' })),
    ]),
    ...gaTbSheets(tb),
  ];
  const head = gaFileHead(letterhead, 'Audit pack', `${range.from} to ${range.to}`, actor.name);
  const name = `${letterhead.code}-audit-pack-${range.from}-to-${range.to}.xlsx`;
  const body = await gaXlsx(sheets, head, { creator: actor.name });
  const rows = sheets.reduce((n, s) => n + s.rows.length, 0);
  await gaAuditExport({ bookId, actor, entity: 'audit_pack', report: 'audit-pack', format: 'xlsx', params: range, rows, file: name });
  return { name, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', body, rows };
}

// ── The whole book ───────────────────────────────────────────────────────────────────────────────────────────────

// Every ga_* table, and how a row is the book's: a book_id column, the book itself, or (the Tally import staging) its import's book.
async function gaBookTables(qc) {
  const cols = await qc(
    `SELECT c.table_name, c.column_name, c.data_type FROM information_schema.columns c
      JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
     WHERE c.table_schema = 'public' AND c.table_name LIKE 'ga\\_%' ESCAPE '\\'
     ORDER BY c.table_name, c.ordinal_position`);
  const tables = new Map();
  for (const c of cols) {
    if (!tables.has(c.table_name)) tables.set(c.table_name, []);
    tables.get(c.table_name).push(c);
  }
  return tables;
}

const gaIdent = name => {
  if (!/^ga_[a-z0-9_]+$/.test(name)) throw new Error(`gaBookExport: ${name} is not a table name this export reads`);
  return `"${name}"`;
};

// The whole book as JSON (design §8.6): every row of every ga_* table that is the book's, read in ONE snapshot (repeatable read), with a
// manifest of the tables and their row counts. A document's file is left out unless asked for (include_files), and then sent as base64.
// The audit row is written in the same transaction, after the reads.
export async function gaBookExport(bookId, { include_files: includeFiles = false } = {}, actor) {
  const letterhead = await gaLetterhead(bookId);
  const out = await tx(async qc => {
    await qc('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    const tables = await gaBookTables(qc);
    const data = {};
    const manifest = [];
    for (const [table, columns] of [...tables].sort((a, b) => a[0].localeCompare(b[0]))) {
      const names = columns.map(c => c.column_name);
      const select = columns.map(c => {
        if (c.data_type === 'bytea') return includeFiles ? `encode("${c.column_name}", 'base64') AS "${c.column_name}"` : `NULL::text AS "${c.column_name}"`;
        return `"${c.column_name}"`;
      }).join(', ');
      let where;
      if (table === 'ga_books') where = 'id = $1';
      else if (names.includes('book_id')) where = 'book_id = $1';
      else if (names.includes('import_id')) where = 'import_id IN (SELECT id FROM ga_imports WHERE book_id = $1)';
      else { manifest.push({ table, rows: 0, skipped: 'not kept by book' }); continue; }
      const order = names.includes('id') ? ' ORDER BY id' : '';
      const rows = await qc(`SELECT ${select} FROM ${gaIdent(table)} WHERE ${where}${order}`, [bookId]);
      data[table] = rows;
      manifest.push({ table, rows: rows.length, ...(columns.some(c => c.data_type === 'bytea') && !includeFiles ? { files: 'left out (ask with include_files)' } : {}) });
    }
    const total = manifest.reduce((n, m) => n + m.rows, 0);
    const name = `${letterhead.code}-book-export-${new Date().toISOString().slice(0, 10)}.json`;
    await gaAudit(qc, { bookId, entity: 'book', entityId: bookId, action: 'export', userId: actor.id, userName: actor.name, source: 'ui',
      after: { report: 'book-export', format: 'json', params: { include_files: includeFiles }, rows: total, file: name, tables: manifest.length } });
    return { name, total, body: { manifest: { book: letterhead, exported_at: new Date().toISOString(), exported_by: actor.name,
      snapshot: 'one repeatable-read transaction', tables: manifest, money: 'NUMERIC as the database holds it (rupees)' }, tables: data } };
  });
  return { name: out.name, mime: 'application/json', body: Buffer.from(JSON.stringify(out.body)), rows: out.total };
}

// The exports of a book, newest first: who took what, when, in what format (the audit rows with action 'export').
export async function gaExportHistory(bookId) {
  const rows = await q(
    `SELECT id, at, user_name, entity, after FROM ga_audit_log WHERE book_id = $1 AND action = 'export' ORDER BY at DESC, id DESC LIMIT 200`, [bookId]);
  return { exports: rows.map(r => ({ id: Number(r.id), at: r.at, user_name: r.user_name, entity: r.entity, report: r.after?.report ?? r.entity,
    format: r.after?.format ?? null, rows: r.after?.rows ?? null, file: r.after?.file ?? null, params: r.after?.params ?? {} })) };
}
