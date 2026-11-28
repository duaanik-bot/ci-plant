// General Accounting — Compliance: the GST returns DATA (design 2026-11-20 §8.3; master design rows B15–B17, B20, B21, B33–B36, B57,
// C4). Prepared here, never filed here: sending and filing go through the GST portal link (ga-gst-returns.js, design 2026-11-21), which
// reads what this file prepares. GSTR-1 (B2B, B2CL, B2CS, CDNR, HSN summary, documents issued) with its JSON in the offline tool's
// shape (format to confirm), the GSTR-1A amendments list, GSTR-3B tables 3.1, 3.2 and 4 with 3B against the books' tax ledgers,
// a GSTR-2B file brought in and matched against the purchase register with the ITC at risk, IMS actions recorded here, the ITC
// register (eligible, ineligible, blocked, reverse charge, the 180-day reversals), the rule 42 and inverted-duty workings, GSTR-9's
// annual tables, and e-invoice and e-way bill applicability with their JSON for the portals' bulk tools (format to confirm).
//
// What it reads: ga_voucher_taxes of POSTED vouchers that are neither reversed nor reversals (a reversed voucher's tax rows are
// void: the foundation's rule) nor the year-end close's closing journals (source_type 'yearend', core.js GA_YEAREND_SOURCE: they
// move the year's income and expenses, never a supply), their vouchers and party ledgers, the book's tax profile and its ACTIVE
// rules. Tax on advances (GSTR-1 Table 11, lib gaAdvanceOf) is liability, never a supply: it is kept out of the invoice tables,
// the HSN summaries, rule 42's turnover, the inverted-duty turnover, e-invoices and e-way bills. A tax row carries
// positive figures; the voucher type says which way it counts (lib gaGstDocOf, gaInwardSign). The arrangement and the arithmetic
// are the pure lib (client/src/lib/general-accounting/compliance.js). The reads take a query function `q`; the writes (an
// import, an IMS action, an export's audit row) the transaction's qc / oc.

import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaIdOf, gaOptionalText } from './ga-masters.js';
import { gaGstinProblem, gaTaxId } from './ga-tax-in.js';
import { plantDateStr } from './plant-calendar.js';
import { gaActorOf, gaBad, gaBodyOf, gaDayField, gaTaxProfileView, gaWordField } from './ga-compliance.js';
import {
  GA_IMPORT_SOURCES,
  GA_PREPARED_NOTE, gaAddHeads, gaAdvanceOf, gaDocKey, gaDocNoOf, gaDocSeries, gaZeroHeads, gaEinvoiceApplies, gaEinvoiceDoc, gaEwbJson, gaEwbNeeded, gaGstDocOf, gaGstr1,
  gaGstr1Json, gaGstr3b, gaInwardSign, gaIrpJson, gaIsService, gaItc180, gaMatch2b, gaPeriodOf, gaRuleOn,
} from '../../client/src/lib/general-accounting/compliance.js';
import { GA_MAX_PAISE, gaFromPaise, gaToPaise } from '../../client/src/lib/general-accounting/money.js';
import { GA_YEAREND_SOURCE } from '../../client/src/lib/general-accounting/core.js';

const RULE_COLS = 'id, rule_key, version, area, title, params, effective_from, effective_to, status, confidence';
const activeRules = (q, bookId) => q(`SELECT ${RULE_COLS} FROM ga_tax_rules WHERE book_id = $1 AND status = 'active'`, [bookId]);
const MAX_IDS = 500;
// The year-end close's closing journals are not GST or TDS documents: every read here leaves them out.
const NOT_YEAREND = `v.source_type IS DISTINCT FROM '${GA_YEAREND_SOURCE}'`;
const supplies = rows => rows.filter(r => !gaAdvanceOf(r));

// A period a GST return covers: a month ('2027-01') or a quarter of a financial year ('2026-27-Q4'); a year for GSTR-9.
export function gaGstPeriod(key, { year = false } = {}) {
  const p = gaPeriodOf(typeof key === 'string' ? key.trim() : key);
  if (!p || (year ? p.kind !== 'year' : p.kind === 'year')) {
    throw gaBad(year ? 'Say the financial year, like 2026-27.' : 'Say the period: a month like 2027-01, or a quarter like 2026-27-Q4.', 'period');
  }
  return p;
}
// A range of days for a register.
export function gaRange(from, to) {
  const f = gaDayField(from, 'from', 'the first day', { required: true });
  const t = gaDayField(to, 'to', 'the last day', { required: true });
  if (t < f) throw gaError(400, 'GA_BAD_DATE', 'The period ends before it starts.', { field: 'to' });
  return { from: f, to: t };
}

// The book's GST tax rows of one direction between two days, in paise, as the lib reads them. An outward row's doc_no is the number its
// document was issued with (lib gaDocNoOf: the ERP's or Tally's for what they made, the voucher number for what was made here); an
// inward row's is the supplier's own (its reference, else the party line's bill reference).
export async function gaGstRows(q, bookId, { from, to, direction, bookState }) {
  const rows = await q(
    `SELECT t.id AS tax_id, t.line_no, t.rule_key, t.section_code, t.hsn_sac, t.description, t.taxable_value, t.rate, t.cgst, t.sgst, t.igst, t.cess,
            t.place_of_supply, t.supply_type, t.party_gstin, t.reverse_charge, t.itc_eligibility,
            v.id AS voucher_id, v.voucher_type, v.number, v.voucher_date, v.reference, v.source_type, v.total, v.party_ledger_id,
            pl.name AS party_name, pl.gstin AS ledger_gstin, pl.state_code AS ledger_state, COALESCE(al.uqc, h.uqc) AS uqc,
            al.qty AS row_qty, (al.id IS NOT NULL) AS has_row,
            pb.bill_ref AS party_bill_ref, pb.bill_date AS party_bill_date
       FROM ga_voucher_taxes t
       JOIN ga_vouchers v ON v.id = t.voucher_id AND v.book_id = t.book_id
       LEFT JOIN ga_ledgers pl ON pl.id = v.party_ledger_id AND pl.book_id = v.book_id
       LEFT JOIN ga_hsn_codes h ON h.book_id = t.book_id AND h.code = t.hsn_sac
       LEFT JOIN ga_arap_lines al ON al.voucher_id = v.id AND al.voucher_line_no = t.line_no
       LEFT JOIN LATERAL (SELECT l.bill_ref, l.bill_date FROM ga_voucher_lines l
                           WHERE l.voucher_id = v.id AND l.ledger_id = v.party_ledger_id ORDER BY l.line_no LIMIT 1) pb ON true
      WHERE t.book_id = $1 AND t.tax_kind = 'gst' AND t.direction = $2
        AND v.status = 'posted' AND v.reversed_by_id IS NULL AND v.reversal_of_id IS NULL AND ${NOT_YEAREND}
        AND v.voucher_date >= $3 AND v.voucher_date <= $4
      ORDER BY v.voucher_date, v.number, t.id`, [bookId, direction, from, to]);
  return rows.map(r => {
    const gstin = gaTaxId(r.party_gstin) || gaTaxId(r.ledger_gstin) || null;
    const partyState = r.ledger_state || (gstin ? gstin.slice(0, 2) : null);
    return {
      tax_id: r.tax_id, line_no: r.line_no ?? null, voucher_id: r.voucher_id, voucher_type: r.voucher_type, number: r.number, voucher_date: r.voucher_date,
      reference: r.reference, source_type: r.source_type ?? null, total_paise: gaToPaise(r.total), party_ledger_id: r.party_ledger_id, party_name: r.party_name || '',
      party_gstin: gstin, party_state: partyState,
      place_of_supply: r.place_of_supply || (direction === 'outward' ? partyState || bookState : bookState),
      supply_type: r.supply_type, hsn_sac: r.hsn_sac, description: r.description, rate: r.rate == null ? null : Number(r.rate),
      reverse_charge: r.reverse_charge === true, itc_eligibility: r.itc_eligibility, uqc: r.uqc || null, rule_key: r.rule_key, section_code: r.section_code,
      // the bill form's line row of the tax row, where there is one (own invoicing): its quantity, in thousandths, and its UQC first
      qty_e3: r.row_qty == null ? null : Math.round(Number(r.row_qty) * 1000), has_row: r.has_row === true,
      // the number the document was issued with: ours as GA, the ERP or Tally issued it (gaDocNoOf); a purchase's, its supplier's bill
      doc_no: direction === 'outward' ? gaDocNoOf(r) : r.reference || r.party_bill_ref || r.number, doc_date: r.party_bill_date || r.voucher_date,
      taxable_value_paise: gaToPaise(r.taxable_value), igst_paise: gaToPaise(r.igst), cgst_paise: gaToPaise(r.cgst),
      sgst_paise: gaToPaise(r.sgst), cess_paise: gaToPaise(r.cess),
    };
  });
}

// The facts every GST read needs: the profile (effective), the book's state and the active rules.
async function gaGstFacts(q, bookId) {
  const view = await gaTaxProfileView(q, bookId);
  return { view, bookState: view.effective.state_code, rules: await activeRules(q, bookId) };
}
const gaItemOf = async (q, bookId, kind, periodKey) => (await q(
  `SELECT id, kind, period_key, title, due_on, status, filed_reference, filed_on, filed_recorded_by FROM ga_compliance_items
    WHERE book_id = $1 AND kind = $2 AND period_key = $3`, [bookId, kind, periodKey]))[0] ?? null;

// Documents grouped from tax rows: one per voucher with its lines.
function gaDocsOf(rows) {
  const docs = new Map();
  for (const r of rows) {
    if (!docs.has(r.voucher_id)) {
      docs.set(r.voucher_id, {
        voucher_id: r.voucher_id, voucher_type: r.voucher_type, number: r.number, reference: r.reference ?? null, source_type: r.source_type ?? null,
        voucher_date: r.voucher_date, total_paise: r.total_paise, party_name: r.party_name, party_gstin: r.party_gstin, party_state: r.party_state, place_of_supply: r.place_of_supply,
        supply_type: r.supply_type || (r.party_gstin ? 'b2b' : 'b2c'), reverse_charge: r.reverse_charge, doc_no: r.doc_no, doc_date: r.doc_date,
        lines: [], taxable_value_paise: 0, igst_paise: 0, cgst_paise: 0, sgst_paise: 0, cess_paise: 0,
      });
    }
    const d = docs.get(r.voucher_id);
    // line_no: the voucher line the tax row names, by which a document with rows finds each item's quantity (ga-gst-docs.js gaDocDetailsFromRows)
    d.lines.push({ line_no: r.line_no ?? null, hsn_sac: r.hsn_sac, description: r.description, rate: r.rate, uqc: r.uqc, itc_eligibility: r.itc_eligibility,
      taxable_value_paise: r.taxable_value_paise, igst_paise: r.igst_paise, cgst_paise: r.cgst_paise, sgst_paise: r.sgst_paise, cess_paise: r.cess_paise });
    for (const h of ['taxable_value_paise', 'igst_paise', 'cgst_paise', 'sgst_paise', 'cess_paise']) d[h] += r[h];
  }
  return [...docs.values()];
}

// The vouchers behind a return's figures, by id, so the page can list the entries behind any figure it shows.
export function gaDocIndex(...lists) {
  const out = {};
  for (const rows of lists) {
    for (const r of rows) {
      if (out[r.voucher_id]) continue;
      out[r.voucher_id] = { voucher_id: r.voucher_id, number: r.number, voucher_date: r.voucher_date, voucher_type: r.voucher_type,
        party_name: r.party_name, party_gstin: r.party_gstin, total_paise: r.total_paise, doc_no: r.doc_no ?? null };
    }
  }
  return out;
}

// ── GSTR-1 ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export async function gaGstr1Data(q, bookId, { period }) {
  const p = gaGstPeriod(period);
  const { view, bookState, rules } = await gaGstFacts(q, bookId);
  const rule = gaRuleOn(rules, 'IN.GST.RETURN.GSTR1', p.to);
  const rows = await gaGstRows(q, bookId, { from: p.from, to: p.to, direction: 'outward', bookState });
  const docs = gaDocSeries(await q(
    `SELECT v.voucher_type, v.number, v.source_type, v.reference, (v.reversed_by_id IS NOT NULL) AS reversed FROM ga_vouchers v
      WHERE v.book_id = $1 AND v.status = 'posted' AND v.reversal_of_id IS NULL AND v.voucher_type IN ('sales', 'credit_note', 'debit_note', 'receipt')
        AND ${NOT_YEAREND} AND v.voucher_date >= $2 AND v.voucher_date <= $3
        AND EXISTS (SELECT 1 FROM ga_voucher_taxes t WHERE t.voucher_id = v.id AND t.tax_kind = 'gst' AND t.direction = 'outward')
      ORDER BY v.number`, [bookId, p.from, p.to]));
  const sections = gaGstr1({ rows, docs, bookState, b2clOver: Number.isFinite(rule?.params?.b2cl_invoice_value_over) ? rule.params.b2cl_invoice_value_over : null });
  const hsnMissing = sections.hsn_b2b.length + sections.hsn_b2c.length > 0;
  if (hsnMissing) sections.problems.push({ code: 'hsn_qty', message: 'Quantities are not held in General Accounting: fill the HSN summary\'s quantity from the invoices before uploading.' });
  return {
    period: p, gstin: view.effective.gstin, book_state: bookState, rule: rule ? { id: rule.id, rule_key: rule.rule_key, version: rule.version } : null,
    sections, documents: gaDocIndex(rows), item: await gaItemOf(q, bookId, 'GSTR-1', p.key), prepared_note: GA_PREPARED_NOTE,
    format_note: 'The Excel is the dependable download. The JSON follows the offline tool\'s shape and is FORMAT TO CONFIRM against the GST portal\'s published schema before upload.',
  };
}

// The JSON download, audited as an export (action 'export'). Needs the grant's export right: the route checks it.
export async function gaGstr1Export(qc, bookId, body, actor) {
  const by = gaActorOf(actor);
  const b = gaBodyOf(body);
  const data = await gaGstr1Data(qc, bookId, { period: b.period });
  if (!data.gstin) throw gaError(409, 'GA_BAD_INPUT', 'The tax profile has no GSTIN: set it before the JSON is made.', { field: 'gstin' });
  const json = gaGstr1Json({ gstin: data.gstin, periodKey: data.period.key, sections: data.sections });
  await gaAudit(qc, {
    bookId, entity: 'gstr1', entityId: bookId, action: 'export', userId: by.id, userName: by.name,
    reason: `GSTR-1 JSON for ${data.period.label} (format to confirm)`, after: { period: data.period.key, totals: data.sections.totals, problems: data.sections.problems.length },
  });
  return { file_name: `GSTR1_${data.gstin}_${data.period.key}.json`, json };
}

// What changed in GSTR-1 periods already filed: recorded as filed by a person (filed_outside), or filed through the GST portal link and
// confirmed by it (filed_confirmed, ga-gst-returns.js), which counts the same way. Documents of the period reversed after the filing
// (cancelled), and documents posted after it (added, or re-entered in place of a reversed one). Each goes in GSTR-1A while GSTR-3B of
// the period is not filed, and in a later GSTR-1's amendments once it is.
//   "After" a filing recorded by hand is after its day: the day is all a person gives. A filing the link made filed what the link last
//   sent for the period (the portal files what it holds), so "after" is after the moment the books were read for that send (its
//   books_at): what was posted between that send and the filing, filed as sent, is listed too, and nothing the send held is.
// Each amendment carries its document's number as issued (doc_no), the one to amend on the portal.
export async function gaGstr1aData(q, bookId, { period = null } = {}) {
  const p = period ? gaGstPeriod(period) : null;
  const items = await q(
    `SELECT id, period_key, status, filed_on, filed_reference, filed_recorded_by, confirmed_at FROM ga_compliance_items
      WHERE book_id = $1 AND kind = 'GSTR-1' AND status IN ('filed_outside', 'filed_confirmed') AND ($2::text IS NULL OR period_key = $2::text)
      ORDER BY period_key`, [bookId, p?.key ?? null]);
  const out = [];
  for (const item of items) {
    const ip = gaPeriodOf(item.period_key);
    if (!ip || !item.filed_on) continue;
    const confirmed = item.status === 'filed_confirmed';
    const threeB = await gaItemOf(q, bookId, 'GSTR-3B', item.period_key);
    const where = threeB?.status === 'filed_outside' || threeB?.status === 'filed_confirmed'
      ? 'GSTR-3B of the period is recorded as filed: amend in a later GSTR-1 (its amendment tables)'
      : 'GSTR-1A of the period, before GSTR-3B is filed';
    // a confirmed filing's moment: when the books were read for the last accepted live send of the period before it (else the filing's)
    const vouchers = await q(
      `WITH cut AS (
         SELECT COALESCE((SELECT COALESCE((g.payload->>'books_at')::timestamptz, g.created_at) FROM ga_gst_requests g
                            WHERE g.book_id = i.book_id AND g.system = 'gst' AND g.operation = 'gstr1Save' AND g.subject = i.period_key AND g.mode = 'live'
                              AND g.status = 'accepted' AND g.created_at <= i.confirmed_at
                            ORDER BY g.id DESC LIMIT 1), i.confirmed_at) AS at
           FROM ga_compliance_items i WHERE i.id = $4 AND i.status = 'filed_confirmed')
       SELECT v.id, v.voucher_type, v.number, v.reference, v.source_type, v.voucher_date, v.total, v.replaces_voucher_id,
              (v.posted_at AT TIME ZONE 'Asia/Kolkata')::date::text AS posted_day, (v.posted_at > (SELECT at FROM cut)) IS TRUE AS posted_after,
              r.number AS reversal_number, (r.posted_at AT TIME ZONE 'Asia/Kolkata')::date::text AS reversal_day,
              (r.posted_at > (SELECT at FROM cut)) IS TRUE AS reversed_after
         FROM ga_vouchers v LEFT JOIN ga_vouchers r ON r.id = v.reversed_by_id
        WHERE v.book_id = $1 AND v.status = 'posted' AND v.reversal_of_id IS NULL AND ${NOT_YEAREND} AND v.voucher_date >= $2 AND v.voucher_date <= $3
          AND EXISTS (SELECT 1 FROM ga_voucher_taxes t WHERE t.voucher_id = v.id AND t.tax_kind = 'gst' AND t.direction = 'outward')
        ORDER BY v.voucher_date, v.number`, [bookId, ip.from, ip.to, item.id]);
    for (const v of vouchers) {
      const reversedAfter = confirmed ? v.reversed_after === true : v.reversal_day > item.filed_on;
      const postedAfter = confirmed ? v.posted_after === true : v.posted_day > item.filed_on;
      let change = null;
      if (v.reversal_number && reversedAfter) change = 'cancelled_after_filing';
      else if (!v.reversal_number && postedAfter) change = v.replaces_voucher_id ? 're_entered_after_filing' : 'added_after_filing';
      if (!change) continue;
      out.push({
        period_key: item.period_key, period_label: ip.label, filed_on: item.filed_on, filed_reference: item.filed_reference,
        filed_by: confirmed ? 'gsp' : 'person', voucher_id: v.id, voucher_type: v.voucher_type, number: v.number, doc_no: gaDocNoOf(v),
        voucher_date: v.voucher_date, total_paise: gaToPaise(v.total), change, reversal_number: v.reversal_number, where,
      });
    }
  }
  return { periods: items.map(i => i.period_key), amendments: out };
}
export const GA_AMENDMENT_LABELS = Object.freeze({
  cancelled_after_filing: 'Reversed after the filing was recorded', added_after_filing: 'Posted after the filing was recorded',
  re_entered_after_filing: 'Re-entered after the filing was recorded',
});

// ── GSTR-3B ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const ROLE_HEADS = {
  output_igst: ['out', 'igst_paise'], output_cgst: ['out', 'cgst_paise'], output_sgst: ['out', 'sgst_paise'], output_cess: ['out', 'cess_paise'],
  input_igst: ['in', 'igst_paise'], input_cgst: ['in', 'cgst_paise'], input_sgst: ['in', 'sgst_paise'], input_cess: ['in', 'cess_paise'],
};

export async function gaGstr3bData(q, bookId, { period, today = plantDateStr() }) {
  const p = gaGstPeriod(period);
  const { bookState, rules } = await gaGstFacts(q, bookId);
  const outward = await gaGstRows(q, bookId, { from: p.from, to: p.to, direction: 'outward', bookState });
  const inward = await gaGstRows(q, bookId, { from: p.from, to: p.to, direction: 'inward', bookState });
  const itc = await gaItcRegister(q, bookId, { from: p.from, to: p.to, asOn: p.to < today ? p.to : today });
  const working = gaGstr3b({ outward, inward, bookState, reversals180: itc.r37_total });
  // The books' own tax ledgers over the period: every posted voucher, reversals included (they net out what they reverse), the
  // year-end close's closing journals aside.
  const ledgers = await q(
    `SELECT l.tax_role, COALESCE(SUM(vl.debit), 0) AS debit, COALESCE(SUM(vl.credit), 0) AS credit
       FROM ga_voucher_lines vl JOIN ga_vouchers v ON v.id = vl.voucher_id
       JOIN ga_ledgers l ON l.id = vl.ledger_id AND l.book_id = v.book_id
      WHERE v.book_id = $1 AND v.status = 'posted' AND ${NOT_YEAREND} AND v.voucher_date >= $2 AND v.voucher_date <= $3 AND l.tax_role IS NOT NULL
      GROUP BY l.tax_role`, [bookId, p.from, p.to]);
  const net = role => {
    const r = ledgers.find(x => x.tax_role === role);
    if (!r) return 0;
    const dr = gaToPaise(r.debit);
    const cr = gaToPaise(r.credit);
    return role.startsWith('input') ? dr - cr : cr - dr;
  };
  const liability = h => working.t31.a[h] + working.t31.b[h];
  const claimed = h => working.t4.a_total[h] - working.t4.b1_rules_and_17_5[h];
  const vsBooks = Object.entries(ROLE_HEADS).map(([role, [side, head]]) => {
    const returnPaise = side === 'out' ? liability(head) : claimed(head);
    const books = net(role);
    return { role, side, head, return_paise: returnPaise, books_paise: books, difference_paise: books - returnPaise };
  });
  const rcm = { role: 'rcm_payable', side: 'rcm', head: 'tax', return_paise: working.t31.d.igst_paise + working.t31.d.cgst_paise + working.t31.d.sgst_paise + working.t31.d.cess_paise, books_paise: net('rcm_payable') };
  rcm.difference_paise = rcm.books_paise - rcm.return_paise;
  const lock = gaRuleOn(rules, 'IN.GST.RETURN.3B_LOCK', p.to);
  return {
    period: p, ...working, r37: itc.r37_rows, vs_books: [...vsBooks, rcm], documents: gaDocIndex(outward, inward),
    lock_note: lock ? 'From the July 2025 tax period the liability auto-filled from GSTR-1/1A is not editable in GSTR-3B: a correction goes through GSTR-1A (rule IN.GST.RETURN.3B_LOCK).' : null,
    item: await gaItemOf(q, bookId, 'GSTR-3B', p.key), prepared_note: GA_PREPARED_NOTE,
  };
}

// ── GSTR-2B and IMS ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

const GA_2B_LINES_MAX = 10000;
const docTypeOfInward = voucherType => (voucherType === 'credit_note' || voucherType === 'debit_note' ? 'credit_note' : 'invoice');

// One line of a GSTR-2B file, checked (PURE): what the browser read from the file (lib gaRead2b), in paise.
export function gaClean2bLine(raw, i) {
  const at = `lines[${i}]`;
  if (raw === null || typeof raw !== 'object') throw gaBad(`Line ${i + 1} must be an object.`, at);
  const section = gaWordField(raw.section, ['b2b', 'b2ba', 'cdnr', 'cdnra', 'isd', 'impg', 'other'], `${at}.section`, `Line ${i + 1}'s section`, 'b2b');
  const docType = gaWordField(raw.doc_type, ['invoice', 'credit_note', 'debit_note'], `${at}.doc_type`, `Line ${i + 1}'s document type`, 'invoice');
  const docNo = typeof raw.doc_no === 'string' ? raw.doc_no.trim() : '';
  if (!docNo || docNo.length > 100) throw gaBad(`Line ${i + 1} needs its document number (100 characters at most).`, `${at}.doc_no`);
  const gstin = raw.supplier_gstin == null || raw.supplier_gstin === '' ? null : gaTaxId(raw.supplier_gstin);
  if (gstin && !/^[0-9]{2}[0-9A-Z]{13}$/.test(gstin)) throw gaBad(`Line ${i + 1}: ${gstin} is not a GSTIN.`, `${at}.supplier_gstin`);
  const money = {};
  for (const f of ['doc_value_paise', 'taxable_value_paise', 'igst_paise', 'cgst_paise', 'sgst_paise', 'cess_paise']) {
    const v = raw[f] ?? 0;
    if (!Number.isSafeInteger(v) || Math.abs(v) >= GA_MAX_PAISE) throw gaError(400, 'GA_BAD_AMOUNT', `Line ${i + 1}: ${f} is a whole number of paise.`, { field: `${at}.${f}` });
    money[f] = v;
  }
  const pos = raw.place_of_supply == null || raw.place_of_supply === '' ? null : String(raw.place_of_supply);
  if (pos && !/^[0-9]{2}$/.test(pos)) throw gaBad(`Line ${i + 1}'s place of supply is a two-digit state code.`, `${at}.place_of_supply`);
  return {
    section, doc_type: docType, doc_no: docNo, supplier_gstin: gstin, supplier_name: gaOptionalText(raw.supplier_name, `${at}.supplier_name`, 200),
    doc_date: gaDayField(raw.doc_date, `${at}.doc_date`, `line ${i + 1}'s date`), place_of_supply: pos, reverse_charge: raw.reverse_charge === true,
    itc_available: gaWordField(raw.itc_available, ['yes', 'no', 'unknown'], `${at}.itc_available`, `Line ${i + 1}'s ITC availability`, 'unknown'),
    reason: gaOptionalText(raw.reason, `${at}.reason`, 500), supplier_period: gaOptionalText(raw.supplier_period, `${at}.supplier_period`, 20), ...money,
  };
}

// Bring in a GSTR-2B: a file the user downloaded from the portal (read in the browser), or — `origin` — what the GST portal link pulled
// (ga-gst-returns.js gaGstr2bPull: 'portal' when live, 'portal_test' in test or sandbox, with the pull's request). Never from the body:
// what a file says it is never makes it a pull, and the database holds an import's origin to its request (ga_gstr2b_origin_guard). A real
// import (a file, a live pull) supersedes the period's earlier real ones, never deleting them; a test pull supersedes nothing and is kept
// apart (gaGstr2bData). A pull may bring in no documents at all (a month with nothing reported); a file must bring some. A file brought in
// before (the same hash) is a warning. Audited as an import.
export async function gaImport2b(qc, oc, bookId, body, actor, { origin = 'file', requestId = null } = {}) {
  const by = gaActorOf(actor);
  const b = gaBodyOf(body);
  if (!['file', 'portal', 'portal_test'].includes(origin)) throw new Error(`gaImport2b: an import comes from a file, a portal pull or a test pull, not ${JSON.stringify(origin)}`);
  if ((origin === 'file') !== (requestId == null)) throw new Error('gaImport2b: a pull names its request, and a file has none');
  const p = gaGstPeriod(b.period_key);
  if (p.kind !== 'month') throw gaBad('A GSTR-2B is for a month: say it like 2027-01.', 'period_key');
  const format = gaWordField(b.source_format, ['json', 'xlsx', 'csv'], 'source_format', 'The file\'s format');
  if (!format) throw gaBad('Say whether the file was JSON, XLSX or CSV.', 'source_format');
  const sha = b.file_sha256 == null || b.file_sha256 === '' ? null : String(b.file_sha256).toLowerCase();
  if (sha && !/^[0-9a-f]{64}$/.test(sha)) throw gaBad('The file\'s fingerprint is a SHA-256 in hex.', 'file_sha256');
  if (!Array.isArray(b.lines) || (b.lines.length === 0 && origin === 'file')) throw gaBad('The file has no documents to bring in.', 'lines');
  if (b.lines.length > GA_2B_LINES_MAX) throw gaBad(`A GSTR-2B file brings in ${GA_2B_LINES_MAX} documents at most.`, 'lines');
  const lines = b.lines.map(gaClean2bLine);
  await oc('SELECT pg_advisory_xact_lock(764107, hashtext($1))', [`${bookId}:${p.key}`]);
  const warnings = [];
  if (sha) {
    const again = await oc(`SELECT id, created_at FROM ga_gstr2b_imports WHERE book_id = $1 AND file_sha256 = $2 ORDER BY id DESC LIMIT 1`, [bookId, sha]);
    if (again) warnings.push(`This file was brought in before (import ${again.id}); the new import replaces it for the period.`);
  }
  const superseded = origin === 'portal_test' ? [] : await qc(
    `UPDATE ga_gstr2b_imports SET status = 'superseded' WHERE book_id = $1 AND period_key = $2 AND status = 'imported' AND origin <> 'portal_test' RETURNING id`, [bookId, p.key]);
  const imp = await oc(
    `INSERT INTO ga_gstr2b_imports (book_id, period_key, file_name, file_sha256, source_format, line_count, notes, origin, request_id, imported_by_id, imported_by,
                                    created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $10, $11) RETURNING id, period_key, file_name, line_count, status, origin, request_id, created_at`,
    [bookId, p.key, gaOptionalText(b.file_name, 'file_name', 255), sha, format, lines.length, gaOptionalText(b.notes, 'notes', 1000), origin, requestId, by.id, by.name]);
  await qc(
    `INSERT INTO ga_gstr2b_lines (book_id, import_id, row_no, section, supplier_gstin, supplier_name, doc_type, doc_no, doc_date, doc_value, place_of_supply,
                                  reverse_charge, taxable_value, igst, cgst, sgst, cess, itc_available, reason, supplier_period, created_by_id, created_by)
     SELECT $1, $2, x.row_no, x.section, x.supplier_gstin, x.supplier_name, x.doc_type, x.doc_no, x.doc_date, x.doc_value::numeric, x.place_of_supply,
            x.reverse_charge, x.taxable_value::numeric, x.igst::numeric, x.cgst::numeric, x.sgst::numeric, x.cess::numeric, x.itc_available, x.reason,
            x.supplier_period, $3, $4
       FROM jsonb_to_recordset($5::jsonb) AS x(row_no int, section text, supplier_gstin text, supplier_name text, doc_type text, doc_no text,
            doc_date text, doc_value text, place_of_supply text, reverse_charge boolean, taxable_value text, igst text, cgst text, sgst text,
            cess text, itc_available text, reason text, supplier_period text)`,
    [bookId, imp.id, by.id, by.name, JSON.stringify(lines.map((l, i) => ({
      row_no: i + 1, section: l.section, supplier_gstin: l.supplier_gstin, supplier_name: l.supplier_name, doc_type: l.doc_type, doc_no: l.doc_no,
      doc_date: l.doc_date, doc_value: gaFromPaise(l.doc_value_paise), place_of_supply: l.place_of_supply, reverse_charge: l.reverse_charge,
      taxable_value: gaFromPaise(l.taxable_value_paise), igst: gaFromPaise(l.igst_paise), cgst: gaFromPaise(l.cgst_paise), sgst: gaFromPaise(l.sgst_paise),
      cess: gaFromPaise(l.cess_paise), itc_available: l.itc_available, reason: l.reason, supplier_period: l.supplier_period,
    })))]);
  await gaAudit(qc, {
    bookId, entity: 'gstr2b_import', entityId: imp.id, action: 'import', userId: by.id, userName: by.name, source: origin === 'file' ? 'import' : 'integration',
    reason: origin === 'file' ? `GSTR-2B for ${p.label}` : `GSTR-2B for ${p.label}, pulled from the GST portal${origin === 'portal' ? '' : ' (test)'}`,
    after: { ...imp, file_sha256: sha, superseded: superseded.map(s => s.id) },
  });
  return { import: imp, superseded: superseded.map(s => s.id), warnings };
}

// The books' inward documents between two days, as the GSTR-2B match and the IMS read them (lib gaMatch2b's books): one a voucher, with
// its supplier, its number as the supplier issued it, its value and its tax.
export async function gaInwardBooks(q, bookId, { from, to }) {
  const { bookState } = await gaGstFacts(q, bookId);
  const inward = await gaGstRows(q, bookId, { from, to, direction: 'inward', bookState });
  return gaDocsOf(inward).map(d => ({
    key: d.voucher_id, voucher_id: d.voucher_id, number: d.number, voucher_type: d.voucher_type, supplier_gstin: d.party_gstin,
    supplier_name: d.party_name, doc_type: docTypeOfInward(d.voucher_type), doc_no: d.doc_no, doc_date: d.doc_date, doc_value_paise: d.total_paise,
    place_of_supply: d.place_of_supply, taxable_value_paise: d.taxable_value_paise, igst_paise: d.igst_paise, cgst_paise: d.cgst_paise, sgst_paise: d.sgst_paise,
    cess_paise: d.cess_paise, reverse_charge: d.reverse_charge,
  }));
}

const IMPORT_COLS = 'id, period_key, file_name, line_count, status, origin, request_id, imported_by, created_at';
const gaPortalLines = async (q, importId) => (await q(`SELECT * FROM ga_gstr2b_lines WHERE import_id = $1 ORDER BY row_no`, [importId])).map(l => ({
  id: l.id, section: l.section, supplier_gstin: l.supplier_gstin, supplier_name: l.supplier_name, doc_type: l.doc_type, doc_no: l.doc_no,
  doc_date: l.doc_date, doc_value_paise: gaToPaise(l.doc_value), place_of_supply: l.place_of_supply, reverse_charge: l.reverse_charge,
  taxable_value_paise: gaToPaise(l.taxable_value), igst_paise: gaToPaise(l.igst), cgst_paise: gaToPaise(l.cgst), sgst_paise: gaToPaise(l.sgst),
  cess_paise: gaToPaise(l.cess), itc_available: l.itc_available, reason: l.reason,
}));

// The period's GSTR-2B (its latest real import: a file brought in, or a live pull) matched against the books' inward documents of the
// period, with the IMS actions recorded here. A pull made in test or sandbox (origin 'portal_test') never feeds that match: it is listed
// apart (`test`), newest first, with the newest one's own match, every part of it TEST.
export async function gaGstr2bData(q, bookId, { period }) {
  const p = gaGstPeriod(period);
  if (p.kind !== 'month') throw gaBad('A GSTR-2B is for a month: say it like 2027-01.', 'period');
  const imp = (await q(`SELECT ${IMPORT_COLS} FROM ga_gstr2b_imports
                         WHERE book_id = $1 AND period_key = $2 AND status = 'imported' AND origin <> 'portal_test' ORDER BY id DESC LIMIT 1`, [bookId, p.key]))[0] ?? null;
  const portal = imp ? await gaPortalLines(q, imp.id) : [];
  const books = await gaInwardBooks(q, bookId, { from: p.from, to: p.to });
  const ims = await q('SELECT id, supplier_gstin, doc_type, doc_key, doc_no, action, itc_reduction, reason, recorded_by, recorded_at, pushed_at FROM ga_ims_actions WHERE book_id = $1', [bookId]);
  const match = gaMatch2b({ books, portal, ims });
  const tests = await q(`SELECT ${IMPORT_COLS} FROM ga_gstr2b_imports WHERE book_id = $1 AND period_key = $2 AND origin = 'portal_test' ORDER BY id DESC LIMIT 10`,
    [bookId, p.key]);
  const test = tests.length ? {
    imports: tests, match: gaMatch2b({ books, portal: await gaPortalLines(q, tests[0].id), ims }),
    note: 'TEST — pulled in test or sandbox mode, from the local stand-in or the GSP\'s sandbox: never the GSTR-2B the match and the ITC go by.',
  } : null;
  return {
    period: p, import: imp, match, ims, test, prepared_note: GA_PREPARED_NOTE,
    format_note: 'A GSTR-2B JSON is read in the shape the portal\'s download has been seen in — FORMAT TO CONFIRM; the portal\'s Excel works by its column names.',
  };
}

// Record an IMS action here for an inward document: accept, reject (with a reason) or keep pending; a credit note also says
// whether it asks for an ITC reduction. The action on the portal itself is the GST link's push (ga-gst-returns.js gaImsPush): this
// records the decision, and recording it again leaves its last push as it was, so the next push sends the new one. Audited.
export async function gaRecordIms(qc, oc, bookId, body, actor) {
  const by = gaActorOf(actor);
  const b = gaBodyOf(body);
  const gstin = gaTaxId(b.supplier_gstin);
  const problem = gaGstinProblem(gstin);
  if (problem) throw gaBad(problem, 'supplier_gstin');
  const docType = gaWordField(b.doc_type, ['invoice', 'credit_note', 'debit_note'], 'doc_type', 'The document type', 'invoice');
  const docNo = typeof b.doc_no === 'string' ? b.doc_no.trim() : '';
  if (!docNo || docNo.length > 100) throw gaBad('Give the document number (100 characters at most).', 'doc_no');
  const action = gaWordField(b.action, ['accept', 'reject', 'pending'], 'action', 'An IMS action');
  if (!action) throw gaBad('Say accept, reject or pending.', 'action');
  const reason = gaOptionalText(b.reason, 'reason', 500);
  if (action === 'reject' && !reason) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why the document is rejected.', { field: 'reason' });
  const reduction = docType === 'credit_note' ? gaWordField(b.itc_reduction, ['required', 'not_required', 'unknown'], 'itc_reduction', 'The ITC reduction', 'unknown') : null;
  const voucherId = b.voucher_id == null || b.voucher_id === '' ? null : gaIdOf(b.voucher_id);
  if (voucherId != null && !(await oc('SELECT id FROM ga_vouchers WHERE id = $1 AND book_id = $2', [voucherId, bookId]))) {
    throw gaError(409, 'GA_WRONG_BOOK', "That voucher isn't one of this book's.", { field: 'voucher_id' });
  }
  const key = gaDocKey(docNo);
  const before = await oc('SELECT * FROM ga_ims_actions WHERE book_id = $1 AND supplier_gstin = $2 AND doc_type = $3 AND doc_key = $4 FOR UPDATE', [bookId, gstin, docType, key]);
  const after = await oc(
    `INSERT INTO ga_ims_actions (book_id, supplier_gstin, doc_type, doc_key, doc_no, doc_date, voucher_id, action, itc_reduction, reason,
                                 recorded_by_id, recorded_by, recorded_at, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now(), $11, $12)
     ON CONFLICT (book_id, supplier_gstin, doc_type, doc_key) DO UPDATE SET doc_no = EXCLUDED.doc_no, doc_date = COALESCE(EXCLUDED.doc_date, ga_ims_actions.doc_date),
       voucher_id = COALESCE(EXCLUDED.voucher_id, ga_ims_actions.voucher_id), action = EXCLUDED.action, itc_reduction = EXCLUDED.itc_reduction,
       reason = EXCLUDED.reason, recorded_by_id = EXCLUDED.recorded_by_id, recorded_by = EXCLUDED.recorded_by, recorded_at = now()
     RETURNING *`,
    [bookId, gstin, docType, key, docNo, gaDayField(b.doc_date, 'doc_date', 'the document date'), voucherId, action, reduction, reason, by.id, by.name]);
  await gaAudit(qc, { bookId, entity: 'ims_action', entityId: after.id, action: 'ims', userId: by.id, userName: by.name, reason: reason || action, before, after });
  return { ...after, note: 'Recorded in General Accounting. On the portal the action is taken there (or by a GSP once connected).' };
}

// ── The ITC register ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

// Every inward GST row of the period, with its eligibility, and the purchase bills whose ITC rule 37 asks to reverse as on `asOn`
// (not paid in full within the rule's days of the bill's date), in proportion to what is unpaid. Bill-wise records come from the
// bill-wise sub-ledger (ga_bills, raised when a purchase posts); a purchase with none is listed as such, never guessed.
export async function gaItcRegister(q, bookId, { from, to, asOn = plantDateStr() }) {
  const { bookState, rules } = await gaGstFacts(q, bookId);
  const rows = await gaGstRows(q, bookId, { from, to, direction: 'inward', bookState });
  const zero = gaZeroHeads;
  const totals = { eligible: zero(), ineligible: zero(), blocked: zero(), not_applicable: zero(), reverse_charge: zero() };
  for (const r of rows) {
    const s = gaInwardSign(r.voucher_type);
    gaAddHeads(totals[r.itc_eligibility] ?? totals.not_applicable, r, s);
    if (r.reverse_charge || r.supply_type === 'rcm') gaAddHeads(totals.reverse_charge, r, s);
  }
  const r37 = gaRuleOn(rules, 'IN.GST.ITC.R37', asOn);
  const purchases = gaDocsOf(rows.filter(r => r.voucher_type === 'purchase' && r.itc_eligibility === 'eligible' && !r.reverse_charge));
  const bills = purchases.length ? await q(
    `SELECT b.id, b.voucher_id, b.bill_ref, b.bill_date, b.amount,
            b.amount - COALESCE((SELECT SUM(a.amount) FROM ga_allocations a WHERE a.bill_id = b.id AND a.status = 'active'), 0) AS outstanding
       FROM ga_bills b WHERE b.book_id = $1 AND b.side = 'payable' AND b.status <> 'cancelled' AND b.voucher_id = ANY($2::int[])`,
    [bookId, purchases.map(p => p.voucher_id)]) : [];
  const r37Rows = [];
  const r37Total = zero();
  let withoutBills = 0;
  for (const p of purchases) {
    const bill = bills.find(b => b.voucher_id === p.voucher_id);
    if (!bill) { withoutBills += 1; continue; }
    if (!r37) continue;
    const itc = p.igst_paise + p.cgst_paise + p.sgst_paise + p.cess_paise;
    const flag = gaItc180({ bill_date: bill.bill_date || p.doc_date, amount_paise: gaToPaise(bill.amount), outstanding_paise: gaToPaise(bill.outstanding), itc_paise: itc },
      asOn, r37.params?.days ?? 180);
    if (!flag) continue;
    const share = h => (itc ? Math.round((p[h] * flag.reverse_paise) / itc) : 0);
    const heads = { taxable_value_paise: 0, igst_paise: share('igst_paise'), cgst_paise: share('cgst_paise'), sgst_paise: share('sgst_paise'), cess_paise: 0 };
    heads.cess_paise = flag.reverse_paise - heads.igst_paise - heads.cgst_paise - heads.sgst_paise;
    gaAddHeads(r37Total, { ...heads, voucher_id: p.voucher_id });
    r37Rows.push({ voucher_id: p.voucher_id, number: p.number, supplier: p.party_name, supplier_gstin: p.party_gstin, bill_ref: bill.bill_ref,
      bill_date: bill.bill_date || p.doc_date, outstanding_paise: gaToPaise(bill.outstanding), amount_paise: gaToPaise(bill.amount), itc_paise: itc,
      days: flag.days, deadline: flag.deadline, reverse_paise: flag.reverse_paise, heads });
  }
  const notes = [];
  if (!r37) notes.push('The 180-day rule (IN.GST.ITC.R37) is not active, so no reversal is worked out: review it in Rules.');
  if (withoutBills) notes.push(`${withoutBills} purchase ${withoutBills === 1 ? 'voucher has' : 'vouchers have'} no bill-wise record, so the 180-day check cannot be made for ${withoutBills === 1 ? 'it' : 'them'}.`);
  notes.push('Blocked credit (s.17(5)), ineligible credit and the rule 37 reversals are as the books record them: confirm with the CA.');
  return {
    from, to, as_on: asOn,
    rows: rows.map(r => ({ ...r, sign: gaInwardSign(r.voucher_type), service: gaIsService(r.hsn_sac) })),
    totals, r37_rows: r37Rows, r37_total: r37Total, notes, documents: gaDocIndex(rows),
  };
}

// ── Rule 42 and the inverted-duty working ────────────────────────────────────────────────────────────────────────────────────────

// The figures rule 42 takes that the books hold, for a period: T (all input tax of the period), T3 (blocked, s.17(5)), E (the
// period's exempt, nil-rated and non-GST supplies) and F (all its supplies). T1, T2 and T4 are the person's to give.
export async function gaRule42Data(q, bookId, { period }) {
  const p = gaGstPeriod(period);
  const { bookState, rules } = await gaGstFacts(q, bookId);
  const inward = await gaGstRows(q, bookId, { from: p.from, to: p.to, direction: 'inward', bookState });
  const outward = supplies(await gaGstRows(q, bookId, { from: p.from, to: p.to, direction: 'outward', bookState }));
  const tax = r => r.igst_paise + r.cgst_paise + r.sgst_paise + r.cess_paise;
  let T = 0;
  let T3 = 0;
  const ids = { T: [], T3: [], E: [], F: [] };
  const keep = (list, id) => { if (!list.includes(id)) list.push(id); };
  for (const r of inward) {
    const s = gaInwardSign(r.voucher_type);
    T += s * tax(r);
    keep(ids.T, r.voucher_id);
    if (r.itc_eligibility === 'blocked') { T3 += s * tax(r); keep(ids.T3, r.voucher_id); }
  }
  let E = 0;
  let F = 0;
  for (const r of outward) {
    const s = gaGstDocOf(r.voucher_type).sign;
    F += s * r.taxable_value_paise;
    keep(ids.F, r.voucher_id);
    if (['nil', 'exempt', 'non_gst'].includes(r.supply_type)) { E += s * r.taxable_value_paise; keep(ids.E, r.voucher_id); }
  }
  const rule = gaRuleOn(rules, 'IN.GST.ITC.R42', p.to);
  return {
    period: p, T, T3, E, F, voucher_ids: ids, documents: gaDocIndex(inward, outward), rule: rule ? { id: rule.id, rule_key: rule.rule_key, version: rule.version, share: rule.params?.non_business_share ?? 5 } : null,
    note: 'Rule 42 working — confirm with the CA. T1 (non-business), T2 (exclusively exempt) and T4 (exclusively taxable) are yours to give; capital goods (rule 43) are not worked here.',
  };
}

// The figures of rule 89(5) the books hold for a period: outward taxable supplies by rate (which rates are "inverted" is the
// CA's call; a rate below the highest rate on inputs is offered as one), ITC on inputs (goods) and on input services, and the
// adjusted total turnover (taxable supplies, zero-rated included, exempt left out). The refund figure is worked out only while the
// rule is active.
export async function gaInvertedData(q, bookId, { from, to }) {
  const { bookState, rules } = await gaGstFacts(q, bookId);
  const outward = supplies(await gaGstRows(q, bookId, { from, to, direction: 'outward', bookState }));
  const inward = await gaGstRows(q, bookId, { from, to, direction: 'inward', bookState });
  const tax = r => r.igst_paise + r.cgst_paise + r.sgst_paise + r.cess_paise;
  const outByRate = new Map();
  let att = 0;
  for (const r of outward) {
    if (['nil', 'exempt', 'non_gst'].includes(r.supply_type)) continue;
    const s = gaGstDocOf(r.voucher_type).sign;
    att += s * r.taxable_value_paise;
    if (r.supply_type === 'export' || r.supply_type === 'sez') continue;
    const k = r.rate ?? 0;
    if (!outByRate.has(k)) outByRate.set(k, { rate: k, turnover_paise: 0, tax_paise: 0, voucher_ids: [] });
    const x = outByRate.get(k);
    x.turnover_paise += s * r.taxable_value_paise;
    x.tax_paise += s * tax(r);
    if (!x.voucher_ids.includes(r.voucher_id)) x.voucher_ids.push(r.voucher_id);
  }
  const inGoods = new Map();
  let itcGoods = 0;
  let itcServices = 0;
  for (const r of inward) {
    if (r.itc_eligibility !== 'eligible') continue;
    const s = gaInwardSign(r.voucher_type);
    if (gaIsService(r.hsn_sac)) { itcServices += s * tax(r); continue; }
    itcGoods += s * tax(r);
    const k = r.rate ?? 0;
    if (!inGoods.has(k)) inGoods.set(k, { rate: k, itc_paise: 0, voucher_ids: [] });
    const y = inGoods.get(k);
    y.itc_paise += s * tax(r);
    if (!y.voucher_ids.includes(r.voucher_id)) y.voucher_ids.push(r.voucher_id);
  }
  const topInput = Math.max(0, ...[...inGoods.keys()]);
  const rule = gaRuleOn(rules, 'IN.GST.REFUND.INVERTED', to);
  return {
    from, to,
    outward_by_rate: [...outByRate.values()].sort((a, b) => a.rate - b.rate).map(x => ({ ...x, inverted: x.rate < topInput })),
    inward_goods_by_rate: [...inGoods.values()].sort((a, b) => a.rate - b.rate),
    net_itc_paise: itcGoods, itc_inputs_and_services_paise: itcGoods + itcServices, adjusted_total_turnover_paise: att, documents: gaDocIndex(outward, inward),
    rule: rule ? { id: rule.id, rule_key: rule.rule_key, version: rule.version, text: rule.params?.text ?? null } : null,
    note: 'Inverted-duty refund working (s.54(3), r.89(5)) — for the CA to confirm: which supplies count as inverted, the relevant period, '
      + 'and capital goods, which the books do not tell apart from inputs.',
  };
}

// ── GSTR-9 ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export async function gaGstr9Data(q, bookId, { fy }) {
  const p = gaGstPeriod(fy, { year: true });
  const { bookState } = await gaGstFacts(q, bookId);
  const outward = await gaGstRows(q, bookId, { from: p.from, to: p.to, direction: 'outward', bookState });
  const inward = await gaGstRows(q, bookId, { from: p.from, to: p.to, direction: 'inward', bookState });
  const zero = gaZeroHeads;
  const add = (into, r, s = 1) => gaAddHeads(into, r, s);
  const t4 = {
    a_b2c: zero(), b_b2b: zero(), c_exports_with_tax: zero(), d_sez_with_tax: zero(), f_advances: zero(), g_reverse_charge_inward: zero(),
    i_credit_notes: zero(), j_debit_notes: zero(),
  };
  const t5 = { a_exports_without_tax: zero(), b_sez_without_tax: zero(), d_exempt: zero(), e_nil: zero(), f_non_gst: zero() };
  for (const r of outward) {
    // 4F: advances on which tax was paid and no invoice issued — the year's advances received (GSTR-1 11A) less those adjusted (11B)
    const advance = gaAdvanceOf(r);
    if (advance) { add(t4.f_advances, r, advance === 'adjusted' ? -1 : 1); continue; }
    const st = r.supply_type || (r.party_gstin ? 'b2b' : 'b2c');
    if (st === 'nil') { add(t5.e_nil, r, gaGstDocOf(r.voucher_type).sign); continue; }
    if (st === 'exempt') { add(t5.d_exempt, r, gaGstDocOf(r.voucher_type).sign); continue; }
    if (st === 'non_gst') { add(t5.f_non_gst, r, gaGstDocOf(r.voucher_type).sign); continue; }
    if (r.voucher_type === 'credit_note') { add(t4.i_credit_notes, r); continue; }
    if (r.voucher_type === 'debit_note') { add(t4.j_debit_notes, r); continue; }
    const withTax = r.igst_paise + r.cgst_paise + r.sgst_paise > 0;
    if (st === 'export') add(withTax ? t4.c_exports_with_tax : t5.a_exports_without_tax, r);
    else if (st === 'sez') add(withTax ? t4.d_sez_with_tax : t5.b_sez_without_tax, r);
    else if (r.party_gstin) add(t4.b_b2b, r);
    else add(t4.a_b2c, r);
  }
  const t6 = { inputs_and_capital_goods: zero(), input_services: zero(), reverse_charge: zero(), import_goods: zero() };
  const t7 = { blocked_17_5: zero(), ineligible: zero() };
  const hsnOut = new Map();
  const hsnIn = new Map();
  const hsnAdd = (map, r, s) => {
    const k = `${r.hsn_sac || ''}|${r.rate ?? ''}`;
    if (!map.has(k)) map.set(k, { hsn_sac: r.hsn_sac || '', rate: r.rate, uqc: r.uqc || 'NOS', ...zero() });
    add(map.get(k), r, s);
  };
  for (const r of supplies(outward)) hsnAdd(hsnOut, r, gaGstDocOf(r.voucher_type).sign);
  for (const r of inward) {
    const s = gaInwardSign(r.voucher_type);
    if (r.reverse_charge || r.supply_type === 'rcm') add(t4.g_reverse_charge_inward, r, s);
    hsnAdd(hsnIn, r, s);
    if (r.itc_eligibility === 'blocked') { add(t7.blocked_17_5, r, s); continue; }
    if (r.itc_eligibility === 'ineligible') { add(t7.ineligible, r, s); continue; }
    if (r.itc_eligibility !== 'eligible') continue;
    if (r.supply_type === 'import' && !gaIsService(r.hsn_sac)) add(t6.import_goods, r, s);
    else if (r.reverse_charge || r.supply_type === 'rcm') add(t6.reverse_charge, r, s);
    else if (gaIsService(r.hsn_sac)) add(t6.input_services, r, s);
    else add(t6.inputs_and_capital_goods, r, s);
  }
  const n = zero();
  for (const k of ['a_b2c', 'b_b2b', 'c_exports_with_tax', 'd_sez_with_tax', 'f_advances', 'g_reverse_charge_inward', 'j_debit_notes']) add(n, t4[k]);
  add(n, t4.i_credit_notes, -1);
  return {
    period: p, t4: { ...t4, n_total: n }, t5, t6, t7, t17: [...hsnOut.values()], t18: [...hsnIn.values()], documents: gaDocIndex(outward, inward),
    item: await gaItemOf(q, bookId, 'GSTR-9', p.key), prepared_note: GA_PREPARED_NOTE,
    note: 'GSTR-9 tables worked from the books for the year. Compare them with the GSTR-1 and GSTR-3B actually filed before filing; '
      + 'capital goods are shown with inputs, as the books do not tell them apart; 4F is the year\'s advances received (GSTR-1 11A) less those '
      + 'adjusted (11B), to confirm with the CA. Whether the book must file is to confirm (rule IN.GST.RETURN.GSTR9).',
  };
}

// ── e-Invoice and e-way bill ─────────────────────────────────────────────────────────────────────────────────────────────────────

// The seller of an e-invoice or an e-way bill: the book's tax profile, as effective (ga-gst-docs.js reads it the same way).
export const gaSellerOf = view => ({
  gstin: view.effective.gstin, legal_name: view.effective.legal_name, address: view.effective.address, city: view.effective.city,
  pin: view.effective.pin, state_code: view.effective.state_code,
});

export async function gaEinvoiceData(q, bookId, { from, to, today = plantDateStr() }) {
  const { view, bookState, rules } = await gaGstFacts(q, bookId);
  const applies = gaEinvoiceApplies({ rules, profile: view.effective, day: to });
  const docs = gaDocsOf(supplies(await gaGstRows(q, bookId, { from, to, direction: 'outward', bookState })))
    .filter(d => ['sales', 'credit_note', 'debit_note'].includes(d.voucher_type))
    .map(d => ({ ...d, ...gaEinvoiceDoc(d, { applies, rules, profile: view.effective, today }) }));
  return {
    from, to, applies, docs, prepared_note: GA_PREPARED_NOTE,
    format_note: 'The IRP JSON follows the e-invoice schema 1.1 — FORMAT TO CONFIRM against the IRP\'s notified schema (EINVOICE_SCHEMA on the e-invoice portal). '
      + 'Nothing is sent: the IRN comes from uploading on the IRP.',
  };
}

async function gaPickDocs(q, bookId, b, docs) {
  const ids = Array.isArray(b.voucher_ids) ? [...new Set(b.voucher_ids.map(gaIdOf))] : null;
  if (ids && (ids.length > MAX_IDS || ids.some(i => i == null))) throw gaBad(`Pick up to ${MAX_IDS} vouchers by id.`, 'voucher_ids');
  return ids ? docs.filter(d => ids.includes(d.voucher_id)) : docs;
}

export async function gaEinvoiceExport(qc, bookId, body, actor, { today = plantDateStr() } = {}) {
  const by = gaActorOf(actor);
  const b = gaBodyOf(body);
  const range = gaRange(b.from, b.to);
  const data = await gaEinvoiceData(qc, bookId, { ...range, today });
  // an imported voucher's IRN is the system's it came from (Tally, a spreadsheet): it is passed over, and counted (plan 2026-11-27 Task 14)
  const wanted = (await gaPickDocs(qc, bookId, b, data.docs)).filter(d => d.needs || Array.isArray(b.voucher_ids));
  const imported = wanted.filter(d => GA_IMPORT_SOURCES.includes(d.source_type)).length;
  const picked = wanted.filter(d => !GA_IMPORT_SOURCES.includes(d.source_type));
  if (!picked.length) {
    throw gaError(409, 'GA_BAD_INPUT', imported ? `No invoice in that period needs an IRN from General Accounting: ${imported} imported ${imported === 1 ? 'is' : 'are'} `
      + 'left out, as the system they came from made their IRNs.' : 'No invoice in that period needs an IRN on what the profile and the rules say.');
  }
  const view = await gaTaxProfileView(qc, bookId);
  const out = picked.map(d => ({ voucher_id: d.voucher_id, number: d.number, ...gaIrpJson(d, gaSellerOf(view)) }));
  await gaAudit(qc, {
    bookId, entity: 'einvoice', entityId: bookId, action: 'export', userId: by.id, userName: by.name,
    reason: `IRP JSON for ${out.length} ${out.length === 1 ? 'document' : 'documents'} (format to confirm)`, after: { from: range.from, to: range.to, numbers: out.map(o => o.number) },
  });
  return { file_name: `IRP_${view.effective.gstin || 'book'}_${range.from}_${range.to}.json`, json: out.map(o => o.json), to_fill: out.map(o => ({ number: o.number, to_fill: o.to_fill })),
    left_out_imported: imported };
}

export async function gaEwbData(q, bookId, { from, to }) {
  const { bookState, rules } = await gaGstFacts(q, bookId);
  const docs = gaDocsOf(supplies(await gaGstRows(q, bookId, { from, to, direction: 'outward', bookState })))
    .filter(d => d.voucher_type === 'sales')
    .map(d => ({ ...d, ...gaEwbNeeded(d, gaRuleOn(rules, 'IN.GST.EWB.THRESHOLD', d.voucher_date)) }));
  return {
    from, to, docs, prepared_note: GA_PREPARED_NOTE,
    rule: gaRuleOn(rules, 'IN.GST.EWB.THRESHOLD', to) ? 'IN.GST.EWB.THRESHOLD' : null,
    format_note: 'The bulk-generation JSON is FORMAT TO CONFIRM against the e-way bill portal\'s schema; transport details are filled in the tool. '
      + 'Cancelling an e-way bill is an API action: Not connected.',
  };
}

export async function gaEwbExport(qc, bookId, body, actor) {
  const by = gaActorOf(actor);
  const b = gaBodyOf(body);
  const range = gaRange(b.from, b.to);
  const data = await gaEwbData(qc, bookId, range);
  const wanted = (await gaPickDocs(qc, bookId, b, data.docs)).filter(d => d.needs || Array.isArray(b.voucher_ids));
  const imported = wanted.filter(d => GA_IMPORT_SOURCES.includes(d.source_type)).length;
  const picked = wanted.filter(d => !GA_IMPORT_SOURCES.includes(d.source_type));
  if (!picked.length) {
    throw gaError(409, 'GA_BAD_INPUT', imported ? `No invoice in that period needs an e-way bill from General Accounting: ${imported} imported ${imported === 1 ? 'is' : 'are'} `
      + 'left out, as the system they came from made their e-way bills.' : 'No invoice in that period needs an e-way bill on what the rule says.');
  }
  const view = await gaTaxProfileView(qc, bookId);
  const json = gaEwbJson(picked, gaSellerOf(view));
  await gaAudit(qc, {
    bookId, entity: 'ewaybill', entityId: bookId, action: 'export', userId: by.id, userName: by.name,
    reason: `e-way bill JSON for ${picked.length} ${picked.length === 1 ? 'invoice' : 'invoices'} (format to confirm)`, after: { from: range.from, to: range.to, numbers: picked.map(d => d.number) },
  });
  return { file_name: `EWB_${view.effective.gstin || 'book'}_${range.from}_${range.to}.json`, json, left_out_imported: imported };
}
