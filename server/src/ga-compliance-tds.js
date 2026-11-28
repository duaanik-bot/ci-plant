// General Accounting — Compliance: TDS and TCS data (design 2026-11-20 §8.3; master design rows B18, B19, B37, C4). Prepared, never
// filed: the TDS payable register by section, month and deductee, with each deduction mapped to the challan that deposited it and
// the interest a late deposit carries; the challans themselves; Form 140's quarterly data (was 26Q) with its error checks; the TDS
// customers deducted (receivable), matched against a Form 26AS / AIS file brought in; and the TCS register.
//
// What it reads: ga_voucher_taxes rows of kind 'tds' (direction 'payable': we deducted; 'receivable': a customer deducted) and
// 'tcs' on POSTED vouchers that are neither reversed nor reversals nor the year-end close's closing journals (source_type
// 'yearend', core.js GA_YEAREND_SOURCE), with their vouchers and party ledgers, and the ACTIVE rules:
// the section rules (IN.TDS.393.*), the deposit rule (IN.TDS.DEPOSIT), the interest rule (IN.TDS.INTEREST) and the no-PAN rule
// (IN.TDS.NOPAN). Interest is worked out only when the interest and deposit rules are active; a row's rate is checked only against
// an active rule. The arithmetic is the pure lib.

import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaIdOf, gaOptionalText } from './ga-masters.js';
import { gaTaxId } from './ga-tax-in.js';
import { plantDateStr } from './plant-calendar.js';
import { gaActorOf, gaBad, gaBodyOf, gaDayField, gaNeedText, gaPaiseField, gaTaxProfileView, gaWordField } from './ga-compliance.js';
import {
  gaFyStart, gaForm140Checks, gaKindOfPan, gaMatch26as, gaMonthKey, gaPeriodOf, gaQuarterKeyOf, gaRuleOn, gaTdsDueOn, gaTdsLateInterest,
} from '../../client/src/lib/general-accounting/compliance.js';
import { GA_MAX_PAISE, gaFromPaise, gaToPaise } from '../../client/src/lib/general-accounting/money.js';
import { GA_YEAREND_SOURCE } from '../../client/src/lib/general-accounting/core.js';

const RULE_COLS = 'id, rule_key, version, area, title, params, effective_from, effective_to, status, confidence, source_title';
const activeRules = (q, bookId) => q(`SELECT ${RULE_COLS} FROM ga_tax_rules WHERE book_id = $1 AND status = 'active'`, [bookId]);
const CHALLAN_COLS = 'id, book_id, period_key, challan_no, bsr_code, paid_on, amount, section_codes, notes, recorded_by, created_at';
// A closing journal of the year-end close is no deduction: every read here leaves it out.
const NOT_YEAREND = `v.source_type IS DISTINCT FROM '${GA_YEAREND_SOURCE}'`;

export function gaFyField(value) {
  const label = typeof value === 'string' ? value.trim() : '';
  const start = gaFyStart(label);
  if (start == null || Number(label.slice(5, 7)) !== (start + 1) % 100) throw gaBad('Say the financial year, like 2026-27.', 'fy');
  return { label, from: `${start}-04-01`, to: `${start + 1}-03-31` };
}

// The book's TDS or TCS rows of a direction between two days, with the challan each is linked to (deductions only).
export async function gaWithholdingRows(q, bookId, { kind = 'tds', direction, from, to }) {
  const rows = await q(
    `SELECT t.id AS tax_id, t.rule_key, t.section_code, t.taxable_value, t.rate, t.withheld, t.party_pan, t.deductee_kind, t.description,
            v.id AS voucher_id, v.voucher_type, v.number, v.voucher_date, v.reference, v.party_ledger_id,
            pl.name AS party_name, pl.pan AS ledger_pan, pl.gstin AS ledger_gstin,
            k.id AS link_id, c.id AS challan_id, c.challan_no, c.bsr_code, c.paid_on
       FROM ga_voucher_taxes t
       JOIN ga_vouchers v ON v.id = t.voucher_id AND v.book_id = t.book_id
       LEFT JOIN ga_ledgers pl ON pl.id = v.party_ledger_id AND pl.book_id = v.book_id
       LEFT JOIN ga_tds_challan_links k ON k.voucher_tax_id = t.id
       LEFT JOIN ga_tds_challans c ON c.id = k.challan_id
      WHERE t.book_id = $1 AND t.tax_kind = $2 AND t.direction = $3
        AND v.status = 'posted' AND v.reversed_by_id IS NULL AND v.reversal_of_id IS NULL AND ${NOT_YEAREND}
        AND v.voucher_date >= $4 AND v.voucher_date <= $5
      ORDER BY v.voucher_date, v.number, t.id`, [bookId, kind, direction, from, to]);
  return rows.map(r => {
    const pan = gaTaxId(r.party_pan) || gaTaxId(r.ledger_pan) || (r.ledger_gstin ? gaTaxId(r.ledger_gstin).slice(2, 12) : '') || null;
    return {
      tax_id: r.tax_id, rule_key: r.rule_key, section_code: r.section_code, description: r.description, voucher_id: r.voucher_id,
      voucher_type: r.voucher_type, number: r.number, voucher_date: r.voucher_date, reference: r.reference, party_ledger_id: r.party_ledger_id,
      party_name: r.party_name || '', party_pan: pan, deductee_kind: r.deductee_kind || gaKindOfPan(pan),
      rate: r.rate == null ? null : Number(r.rate), taxable_value_paise: gaToPaise(r.taxable_value), withheld_paise: gaToPaise(r.withheld),
      challan: r.challan_id ? { id: r.challan_id, link_id: r.link_id, challan_no: r.challan_no, bsr_code: r.bsr_code, paid_on: r.paid_on } : null,
    };
  });
}

// ── The TDS payable register ─────────────────────────────────────────────────────────────────────────────────────────────────────

// Every deduction of the period with its due day of deposit, its challan, and the interest a late (or, unpaid, an overdue) deposit
// carries as on `asOn`; and the totals by section and month, and by deductee.
export async function gaTdsPayable(q, bookId, { from, to, asOn = plantDateStr() }) {
  const rules = await activeRules(q, bookId);
  const rows = await gaWithholdingRows(q, bookId, { direction: 'payable', from, to });
  const notes = [];
  let anyDeposit = false;
  let anyInterest = false;
  const out = rows.map(r => {
    const deposit = gaRuleOn(rules, 'IN.TDS.DEPOSIT', r.voucher_date);
    const interest = gaRuleOn(rules, 'IN.TDS.INTEREST', r.voucher_date);
    if (deposit) anyDeposit = true;
    if (interest) anyInterest = true;
    const late = deposit && interest
      ? gaTdsLateInterest({ amount_paise: r.withheld_paise, deducted_on: r.voucher_date, paid_on: r.challan?.paid_on ?? null, asOn, deposit: deposit.params, interest: interest.params })
      : { due_on: deposit ? gaTdsDueOn(r.voucher_date, deposit.params) : null, paid_on: r.challan?.paid_on ?? null, late: false, months: 0, interest_paise: 0 };
    return { ...r, month: gaMonthKey(r.voucher_date), quarter: gaQuarterKeyOf(r.voucher_date), ...late, deposited: Boolean(r.challan) };
  });
  if (rows.length && !anyDeposit) notes.push('The TDS deposit rule (IN.TDS.DEPOSIT) is not active, so no due day is shown: review it in Rules.');
  if (rows.length && !anyInterest) notes.push('The TDS interest rule (IN.TDS.INTEREST) is not active, so no interest is worked out: review it in Rules.');
  notes.push('Interest for late deduction is not worked out: the books record a deduction on the date of its voucher. Interest counts each calendar month touched, from deduction to payment: confirm with the CA.');
  const bySection = new Map();
  const byDeductee = new Map();
  for (const r of out) {
    const s = `${r.rule_key || r.section_code || '—'}|${r.month}`;
    if (!bySection.has(s)) bySection.set(s, { rule_key: r.rule_key, section_code: r.section_code, month: r.month, count: 0, base_paise: 0, withheld_paise: 0, deposited_paise: 0, interest_paise: 0, voucher_ids: [] });
    const x = bySection.get(s);
    x.count += 1; x.base_paise += r.taxable_value_paise; x.withheld_paise += r.withheld_paise; x.interest_paise += r.interest_paise;
    if (!x.voucher_ids.includes(r.voucher_id)) x.voucher_ids.push(r.voucher_id);
    if (r.deposited) x.deposited_paise += r.withheld_paise;
    const d = r.party_pan || r.party_name || '—';
    if (!byDeductee.has(d)) byDeductee.set(d, { party_name: r.party_name, party_pan: r.party_pan, count: 0, base_paise: 0, withheld_paise: 0, undeposited_paise: 0, voucher_ids: [] });
    const y = byDeductee.get(d);
    y.count += 1; y.base_paise += r.taxable_value_paise; y.withheld_paise += r.withheld_paise;
    if (!y.voucher_ids.includes(r.voucher_id)) y.voucher_ids.push(r.voucher_id);
    if (!r.deposited) y.undeposited_paise += r.withheld_paise;
  }
  const sum = f => out.reduce((t, r) => t + f(r), 0);
  return {
    from, to, as_on: asOn, rows: out, by_section: [...bySection.values()], by_deductee: [...byDeductee.values()],
    totals: { withheld_paise: sum(r => r.withheld_paise), deposited_paise: sum(r => (r.deposited ? r.withheld_paise : 0)),
      undeposited_paise: sum(r => (r.deposited ? 0 : r.withheld_paise)), interest_paise: sum(r => r.interest_paise), late: out.filter(r => r.late).length },
    notes,
  };
}

// ── Challans ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export async function gaListChallans(q, bookId, { fy }) {
  const f = gaFyField(fy);
  const rows = await q(
    `SELECT ${CHALLAN_COLS.split(', ').map(c => `c.${c}`).join(', ')},
            COALESCE(SUM(k.amount), 0) AS linked, COUNT(k.id)::int AS linked_rows
       FROM ga_tds_challans c LEFT JOIN ga_tds_challan_links k ON k.challan_id = c.id
      WHERE c.book_id = $1 AND c.period_key = ANY($2::text[])
      GROUP BY c.id ORDER BY c.paid_on, c.id`, [bookId, gaPeriodOf(f.label).months]);
  return {
    fy: f.label,
    challans: rows.map(c => ({ ...c, amount_paise: gaToPaise(c.amount), linked_paise: gaToPaise(c.linked), unlinked_paise: gaToPaise(c.amount) - gaToPaise(c.linked) })),
  };
}

// Record a challan paid at the bank (ITNS 281 or its successor): its number, the bank's BSR code, the day, the amount, the month
// of deduction it pays and the sections. The same challan (BSR, number, day) twice is refused.
export async function gaRecordChallan(qc, oc, bookId, body, actor, { today = plantDateStr() } = {}) {
  const by = gaActorOf(actor);
  const b = gaBodyOf(body);
  const challanNo = gaNeedText(b.challan_no, 'challan_no', 'the challan serial number', 30);
  const bsr = b.bsr_code == null || b.bsr_code === '' ? null : String(b.bsr_code).trim();
  if (bsr && !/^[0-9]{7}$/.test(bsr)) throw gaBad('A BSR code is the bank branch\'s seven digits.', 'bsr_code');
  const paidOn = gaDayField(b.paid_on, 'paid_on', 'the day the challan was paid', { required: true });
  if (paidOn > today) throw gaError(400, 'GA_BAD_DATE', 'A challan is recorded once it is paid: its day cannot be in the future.', { field: 'paid_on' });
  const amount = gaPaiseField(b.amount_paise, 'amount_paise', 'The challan amount');
  const period = typeof b.period_key === 'string' ? b.period_key.trim() : '';
  if (!/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(period)) throw gaBad('Say the month of deduction the challan pays, like 2027-01.', 'period_key');
  const sections = Array.isArray(b.section_codes) ? [...new Set(b.section_codes.map(s => String(s).trim()).filter(Boolean))] : [];
  if (sections.some(s => s.length > 50) || sections.length > 20) throw gaBad('Up to 20 sections, each 50 characters at most.', 'section_codes');
  await oc('SELECT pg_advisory_xact_lock(764108, $1)', [bookId]);
  if (await oc('SELECT id FROM ga_tds_challans WHERE book_id = $1 AND challan_no = $2 AND COALESCE(bsr_code, \'\') = COALESCE($3, \'\') AND paid_on = $4', [bookId, challanNo, bsr, paidOn])) {
    throw gaError(409, 'GA_EXISTS', 'That challan (the same BSR code, number and day) is already recorded.', { field: 'challan_no' });
  }
  const row = await oc(
    `INSERT INTO ga_tds_challans (book_id, period_key, challan_no, bsr_code, paid_on, amount, section_codes, notes, recorded_by_id, recorded_by, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6::numeric, $7::text[], $8, $9, $10, $9, $10) RETURNING ${CHALLAN_COLS}`,
    [bookId, period, challanNo, bsr, paidOn, gaFromPaise(amount), sections, gaOptionalText(b.notes, 'notes', 1000), by.id, by.name]);
  await gaAudit(qc, { bookId, entity: 'tds_challan', entityId: row.id, action: 'create', userId: by.id, userName: by.name, after: row });
  return { ...row, amount_paise: amount };
}

// Link deductions (TDS payable rows of this book, on posted vouchers) to the challan that deposited them. A deduction is linked to
// one challan; the challan never carries more than it paid (₹1 of rounding aside).
export async function gaLinkChallan(qc, oc, challanId, body, actor) {
  const by = gaActorOf(actor);
  const b = gaBodyOf(body);
  const ids = Array.isArray(b.voucher_tax_ids) ? [...new Set(b.voucher_tax_ids.map(gaIdOf))] : [];
  if (!ids.length || ids.some(i => i == null) || ids.length > 500) throw gaBad('Pick the deductions to link (up to 500).', 'voucher_tax_ids');
  const challan = await oc(`SELECT ${CHALLAN_COLS} FROM ga_tds_challans WHERE id = $1 FOR UPDATE`, [challanId]);
  if (!challan) throw gaError(404, 'GA_NOT_FOUND');
  const rows = await qc(
    `SELECT t.id, t.withheld, v.number FROM ga_voucher_taxes t JOIN ga_vouchers v ON v.id = t.voucher_id AND v.book_id = t.book_id
      WHERE t.id = ANY($1::int[]) AND t.book_id = $2 AND t.tax_kind = 'tds' AND t.direction = 'payable'
        AND v.status = 'posted' AND v.reversed_by_id IS NULL AND v.reversal_of_id IS NULL AND ${NOT_YEAREND}`, [ids, challan.book_id]);
  if (rows.length !== ids.length) {
    throw gaError(409, 'GA_WRONG_BOOK', "Some of those aren't TDS deductions of this book's posted vouchers.", { field: 'voucher_tax_ids' });
  }
  const taken = await qc('SELECT voucher_tax_id FROM ga_tds_challan_links WHERE voucher_tax_id = ANY($1::int[])', [ids]);
  if (taken.length) throw gaError(409, 'GA_EXISTS', 'A deduction picked is already linked to a challan: unlink it there first.', { field: 'voucher_tax_ids' });
  const linked = gaToPaise((await oc('SELECT COALESCE(SUM(amount), 0) AS s FROM ga_tds_challan_links WHERE challan_id = $1', [challanId])).s);
  const adding = rows.reduce((s, r) => s + gaToPaise(r.withheld), 0);
  if (linked + adding > gaToPaise(challan.amount) + 100) {
    throw gaError(409, 'GA_BAD_AMOUNT', `The challan paid ${gaFromPaise(gaToPaise(challan.amount))}; the deductions linked would come to ${gaFromPaise(linked + adding)}.`);
  }
  const made = [];
  for (const r of rows) {
    if (!(gaToPaise(r.withheld) > 0)) continue;
    made.push(await oc(
      `INSERT INTO ga_tds_challan_links (book_id, challan_id, voucher_tax_id, amount, created_by_id, created_by)
       VALUES ($1, $2, $3, $4::numeric, $5, $6) RETURNING id, challan_id, voucher_tax_id, amount`,
      [challan.book_id, challanId, r.id, gaFromPaise(gaToPaise(r.withheld)), by.id, by.name]));
  }
  await gaAudit(qc, { bookId: challan.book_id, entity: 'tds_challan', entityId: challanId, action: 'link', userId: by.id, userName: by.name,
    after: { links: made, numbers: rows.map(r => r.number) } });
  return { challan_id: challanId, linked: made.length };
}

export async function gaUnlinkChallan(qc, oc, linkId, body, actor) {
  const by = gaActorOf(actor);
  const b = gaBodyOf(body);
  const reason = typeof b.reason === 'string' ? b.reason.trim().slice(0, 500) : '';
  if (!reason) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why the deduction is unlinked from the challan.', { field: 'reason' });
  const before = await oc('SELECT id, book_id, challan_id, voucher_tax_id, amount FROM ga_tds_challan_links WHERE id = $1 FOR UPDATE', [linkId]);
  if (!before) throw gaError(404, 'GA_NOT_FOUND');
  await qc('DELETE FROM ga_tds_challan_links WHERE id = $1', [linkId]);
  await gaAudit(qc, { bookId: before.book_id, entity: 'tds_challan', entityId: before.challan_id, action: 'unlink', userId: by.id, userName: by.name, reason, before });
  return { unlinked: linkId };
}

// ── Form 140 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

// A quarter's deductee rows as Form 140 (was 26Q) takes them, each with its checks (lib gaForm140Checks: PAN shape, a missing
// challan, a rate that is not the rule's, thresholds), the deductor's details and the challans of the quarter. Prepared, never
// filed: the statement is made in the department's utility and furnished there.
export async function gaForm140Data(q, bookId, { fy, quarter }) {
  const f = gaFyField(fy);
  const qn = Number(quarter);
  if (![1, 2, 3, 4].includes(qn)) throw gaBad('Say the quarter: 1, 2, 3 or 4.', 'quarter');
  const p = gaPeriodOf(`${f.label}-Q${qn}`);
  const rules = await activeRules(q, bookId);
  const view = await gaTaxProfileView(q, bookId);
  const yearRows = await gaWithholdingRows(q, bookId, { direction: 'payable', from: f.from, to: p.to });
  const running = new Map();
  const rows = [];
  for (const r of yearRows) {
    const k = `${r.party_pan || r.party_ledger_id || r.party_name}|${r.rule_key}`;
    running.set(k, (running.get(k) ?? 0) + r.taxable_value_paise);
    if (r.voucher_date < p.from) continue;
    const rule = r.rule_key ? gaRuleOn(rules, r.rule_key, r.voucher_date) : null;
    const noPan = gaRuleOn(rules, 'IN.TDS.NOPAN', r.voucher_date);
    const checks = gaForm140Checks(r, { rule, noPan: noPan?.params ?? null, aggregate_paise: running.get(k) });
    rows.push({ ...r, section: rule?.params?.section ? `${rule.params.section} ${rule.params.table_item ?? ''}`.trim() : r.section_code, checks });
  }
  const challans = await q(`SELECT ${CHALLAN_COLS} FROM ga_tds_challans WHERE book_id = $1 AND period_key = ANY($2::text[]) ORDER BY paid_on, id`, [bookId, p.months]);
  const deductor = [];
  if (!view.effective.tan) deductor.push({ level: 'error', code: 'no_tan', message: 'The tax profile has no TAN: Form 140 cannot be furnished without it.' });
  if (view.effective.tds_deductor !== 'yes') deductor.push({ level: 'warning', code: 'tds_off', message: 'The tax profile does not say this book deducts TDS (To confirm).' });
  const count = level => rows.reduce((n, r) => n + r.checks.filter(c => c.level === level).length, 0) + deductor.filter(c => c.level === level).length;
  return {
    fy: f.label, quarter: qn, period: p, deductor: { tan: view.effective.tan, pan: view.effective.pan, name: view.effective.legal_name, checks: deductor },
    rows, challans: challans.map(c => ({ ...c, amount_paise: gaToPaise(c.amount) })),
    summary: { rows: rows.length, errors: count('error'), warnings: count('warning'), withheld_paise: rows.reduce((s, r) => s + r.withheld_paise, 0) },
    prepared_note: 'Prepared by General Accounting — the statement is made in the department\'s return preparation utility and furnished on the government portal.',
  };
}

// ── TDS receivable and Form 26AS / AIS ───────────────────────────────────────────────────────────────────────────────────────────

export async function gaTdsReceivable(q, bookId, { fy }) {
  const f = gaFyField(fy);
  const books = (await gaWithholdingRows(q, bookId, { direction: 'receivable', from: f.from, to: f.to }))
    .map(r => ({ id: r.tax_id, voucher_id: r.voucher_id, number: r.number, party_name: r.party_name, party_pan: r.party_pan, section_code: r.section_code,
      voucher_date: r.voucher_date, withheld_paise: r.withheld_paise, taxable_value_paise: r.taxable_value_paise }));
  const imp = (await q(`SELECT id, fy_label, kind, file_name, line_count, imported_by, created_at FROM ga_26as_imports
                         WHERE book_id = $1 AND fy_label = $2 AND status = 'imported' ORDER BY id DESC LIMIT 1`, [bookId, f.label]))[0] ?? null;
  const credits = imp ? (await q('SELECT * FROM ga_26as_lines WHERE import_id = $1 ORDER BY row_no', [imp.id])).map(l => ({
    id: l.id, deductor_name: l.deductor_name, deductor_tan: l.deductor_tan, section_code: l.section_code, txn_date: l.txn_date,
    amount_paid_paise: gaToPaise(l.amount_paid), tds_deducted_paise: gaToPaise(l.tds_deducted), tds_deposited_paise: gaToPaise(l.tds_deposited), booking_status: l.booking_status,
  })) : [];
  return {
    fy: f.label, import: imp, match: gaMatch26as({ books, credits }),
    format_note: 'Form 26AS / AIS is read from a sheet with named columns (TAN of deductor, Tax deducted, …) — FORMAT TO CONFIRM against the file TRACES or the portal gives.',
  };
}

export function gaClean26asCredit(raw, i) {
  const at = `credits[${i}]`;
  if (raw === null || typeof raw !== 'object') throw gaBad(`Row ${i + 1} must be an object.`, at);
  const money = {};
  for (const f of ['amount_paid_paise', 'tds_deducted_paise', 'tds_deposited_paise']) {
    const v = raw[f] ?? 0;
    if (!Number.isSafeInteger(v) || Math.abs(v) >= GA_MAX_PAISE) throw gaError(400, 'GA_BAD_AMOUNT', `Row ${i + 1}: ${f} is a whole number of paise.`, { field: `${at}.${f}` });
    money[f] = v;
  }
  const tan = raw.deductor_tan == null || raw.deductor_tan === '' ? null : gaTaxId(raw.deductor_tan);
  if (tan && !/^[A-Z]{4}[0-9]{5}[A-Z]$/.test(tan)) throw gaBad(`Row ${i + 1}: ${tan} is not a TAN.`, `${at}.deductor_tan`);
  return {
    deductor_name: gaOptionalText(raw.deductor_name, `${at}.deductor_name`, 200), deductor_tan: tan,
    section_code: gaOptionalText(raw.section_code, `${at}.section_code`, 50), txn_date: gaDayField(raw.txn_date, `${at}.txn_date`, `row ${i + 1}'s date`),
    booking_status: gaOptionalText(raw.booking_status, `${at}.booking_status`, 20), ...money,
  };
}

// Bring in a Form 26AS / AIS file the user downloaded (read in the browser). The year's earlier imports are superseded. Audited.
export async function gaImport26as(qc, oc, bookId, body, actor) {
  const by = gaActorOf(actor);
  const b = gaBodyOf(body);
  const f = gaFyField(b.fy_label);
  const kind = gaWordField(b.kind, ['26as', 'ais'], 'kind', 'The file', '26as');
  const format = gaWordField(b.source_format, ['json', 'xlsx', 'csv', 'txt'], 'source_format', 'The file\'s format');
  if (!format) throw gaBad('Say the file\'s format: JSON, XLSX, CSV or TXT.', 'source_format');
  const sha = b.file_sha256 == null || b.file_sha256 === '' ? null : String(b.file_sha256).toLowerCase();
  if (sha && !/^[0-9a-f]{64}$/.test(sha)) throw gaBad('The file\'s fingerprint is a SHA-256 in hex.', 'file_sha256');
  if (!Array.isArray(b.credits) || b.credits.length === 0 || b.credits.length > 10000) throw gaBad('The file brings in between 1 and 10,000 credits.', 'credits');
  const credits = b.credits.map(gaClean26asCredit);
  await oc('SELECT pg_advisory_xact_lock(764109, hashtext($1))', [`${bookId}:${f.label}`]);
  const superseded = await qc(`UPDATE ga_26as_imports SET status = 'superseded' WHERE book_id = $1 AND fy_label = $2 AND status = 'imported' RETURNING id`, [bookId, f.label]);
  const imp = await oc(
    `INSERT INTO ga_26as_imports (book_id, fy_label, kind, file_name, file_sha256, source_format, line_count, imported_by_id, imported_by, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $8, $9) RETURNING id, fy_label, kind, file_name, line_count, status, created_at`,
    [bookId, f.label, kind, gaOptionalText(b.file_name, 'file_name', 255), sha, format, credits.length, by.id, by.name]);
  await qc(
    `INSERT INTO ga_26as_lines (book_id, import_id, row_no, deductor_tan, deductor_name, section_code, txn_date, amount_paid, tds_deducted, tds_deposited,
                                booking_status, created_by_id, created_by)
     SELECT $1, $2, x.row_no, x.deductor_tan, x.deductor_name, x.section_code, x.txn_date, x.amount_paid::numeric, x.tds_deducted::numeric,
            x.tds_deposited::numeric, x.booking_status, $3, $4
       FROM jsonb_to_recordset($5::jsonb) AS x(row_no int, deductor_tan text, deductor_name text, section_code text, txn_date text,
            amount_paid text, tds_deducted text, tds_deposited text, booking_status text)`,
    [bookId, imp.id, by.id, by.name, JSON.stringify(credits.map((c, i) => ({
      row_no: i + 1, deductor_tan: c.deductor_tan, deductor_name: c.deductor_name, section_code: c.section_code, txn_date: c.txn_date,
      amount_paid: gaFromPaise(c.amount_paid_paise), tds_deducted: gaFromPaise(c.tds_deducted_paise), tds_deposited: gaFromPaise(c.tds_deposited_paise),
      booking_status: c.booking_status,
    })))]);
  await gaAudit(qc, {
    bookId, entity: '26as_import', entityId: imp.id, action: 'import', userId: by.id, userName: by.name, source: 'import',
    reason: `Form ${kind === 'ais' ? 'AIS' : '26AS'} for ${f.label}`, after: { ...imp, file_sha256: sha, superseded: superseded.map(s => s.id) },
  });
  return { import: imp, superseded: superseded.map(s => s.id) };
}

// ── TCS ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const GA_TCS_TO_CONFIRM = 'TCS on the sale of scrap: rule IN.TCS.SCRAP, s.394(1) Table item 4 of the Income-tax Act 2025. Whether it applies to '
  + 'this book, its rate and the day it takes effect are for the CA to confirm before the rule is approved in Compliance › Rules; nothing is collected until it is.';

// A TCS rule's rates in words, as the sales form reads them (ga-arap-build.js tcsRateE4: params.rates by the buyer's kind, else params.rate;
// rates.no_pan for a buyer with no PAN): "2%, 5% without the buyer's PAN", "1% to 2% by the buyer's kind"; null when it carries no rate.
function gaTcsRatesText(params) {
  const p = params !== null && typeof params === 'object' ? params : {};
  const rates = p.rates !== null && typeof p.rates === 'object' && !Array.isArray(p.rates) ? p.rates : null;
  const num = v => (v == null || v === '' ? null : Number(v));
  const normal = [...new Set((rates ? Object.entries(rates).filter(([kind]) => kind !== 'no_pan').map(([, v]) => num(v)) : [num(p.rate)])
    .filter(n => Number.isFinite(n)))].sort((a, b) => a - b);
  const noPan = rates ? num(rates.no_pan) : null;
  const withoutPan = Number.isFinite(noPan) ? `${noPan}% without the buyer's PAN` : null;
  if (!normal.length) return withoutPan ? `${withoutPan}, none with it` : null;
  const base = normal.length === 1 ? `${normal[0]}%` : `${normal[0]}% to ${normal[normal.length - 1]}% by the buyer's kind`;
  return withoutPan ? `${base}, ${withoutPan}` : base;
}

// What the TCS register says of its rule (final review, 2026-11-21): while no version of IN.TCS.SCRAP is in force, that it is for the CA to
// confirm and nothing is collected; once one is approved, the version in force, its rates and the source they come from. `rule`: the
// version in force on the register's last day (gaRuleOn), or null.
export function gaTcsRegisterNote(rule) {
  if (!rule) return GA_TCS_TO_CONFIRM;
  const head = `TCS on the sale of scrap: rule ${rule.rule_key} v${rule.version} is in force (approved in Compliance › Rules)`;
  const source = `Rate source: ${rule.source_title || 'none named'}.`;
  const rates = gaTcsRatesText(rule.params);
  return rates ? `${head}: ${rates}. ${source}` : `${head}, but it carries no rate, so nothing is collected under it. ${source}`;
}

export async function gaTcsRegister(q, bookId, { from, to }) {
  const rows = await gaWithholdingRows(q, bookId, { kind: 'tcs', direction: 'payable', from, to });
  const rule = gaRuleOn(await activeRules(q, bookId), 'IN.TCS.SCRAP', to);
  return {
    from, to, rows, total_paise: rows.reduce((s, r) => s + r.withheld_paise, 0),
    rule_active: Boolean(rule),
    note: gaTcsRegisterNote(rule),
  };
}
