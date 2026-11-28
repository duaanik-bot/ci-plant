// General Accounting — ERP sources: HR & Payroll (design 2026-11-20 §8.4; master §4 rows A "HR & Payroll", B42 statutory payables, C9).
//
// HR computes the pay; General Accounting only posts its results (design §2). Payroll names no billing entity, so each of these goes to
// the book whose rule posts it (one book only). What is posted is the month's TOTALS by component, never a person's pay: a payroll
// voucher says what the books must know (expense, payable, recoveries, statutory dues) and nothing of who earned what. An advance names
// the person by their HR code only, never by name.
//
//   hr.run            a FINALISED payroll run, dated the last day of its month:
//                       Dr  Salaries & wages (contractors' pay on its own ledger, overtime and bonus too when the rule names them)
//                       Dr  Employer contributions        (only where hr.run_lines' breakdown carries an employer component)
//                       Cr  Salaries payable              what is payable to the people
//                       Cr  Staff advances / Staff loans  what the pay recovered of them
//                       Cr  PF / ESI / PT / LWF payable   the statutory deductions the breakdown carries (named PF, ESI, PT, LWF)
//                       Cr  Other recoveries              the other deductions (misc, adjustments)
//                       Cr  Paid separately               what was paid outside this payroll and taken off the amount payable
//                       Dr/Cr  Round off                  the rupee rounding of the amount payable
//                     A run that is no longer finalised (unlocked at HR) is `gone`: posted, it is an exception to reverse.
//   hr.payment_batch  a CONFIRMED payment batch: Dr Salaries payable, Cr the bank or cash ledger of its pay channel.
//   hr.advance        an advance transaction: given → Dr Staff advances, Cr cash or bank (a payment); recovered by hand → Dr cash or
//                     bank, Cr Staff advances (a receipt); waived → Dr Advances written off, Cr Staff advances; adjustment → Dr Staff
//                     advances, Cr the adjustment ledger. An opening balance is skipped (the opening balances brought it), and so is a
//                     recovery made through a payroll run (the run's own voucher credits Staff advances with it).
//
// The statutory heads are read from the breakdown's deduction components by their name or code (PF, EPF, Provident Fund; ESI, ESIC;
// PT, Professional Tax; LWF, Labour Welfare). HR's engine computes none of them today: they appear when a person's adjustments carry
// them, and the rest of the machinery is ready for the day HR computes them. The classification needs a professional's confirmation.

import { gaIntBalanced, gaIntDr, gaIntCr, gaIntFingerprint, gaIntLedger, gaIntMappedLedger, gaIntPaise, gaIntProblem, gaIntSigned } from './common.js';
import { gaFormatINR } from '../../../client/src/lib/general-accounting/money.js';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const gaIntMonthName = month => `${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;
// The last day of a month 'YYYY-MM', as 'YYYY-MM-DD'. PURE.
export function gaIntMonthEnd(month) {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${String(last).padStart(2, '0')}`;
}

// A breakdown amount as HR writes it ('1234.00', '-12.50'), as whole paise, exactly. Anything else is 0. PURE.
export function gaIntTextPaise(text) {
  const m = typeof text === 'string' ? /^(-?)([0-9]+)(?:\.([0-9]{1,2}))?$/.exec(text.trim()) : null;
  if (!m) return typeof text === 'number' && Number.isFinite(text) ? gaIntPaise(text) : 0;
  const paise = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  return m[1] === '-' ? -paise : paise;
}

// The statutory heads and how a component is told to be one of them.
export const GA_INT_STATUTORY = Object.freeze([
  Object.freeze({ key: 'pf', label: 'PF', field: 'pf_payable', test: /\b(e?pf|provident\s*fund)\b/i }),
  Object.freeze({ key: 'esi', label: 'ESI', field: 'esi_payable', test: /\b(esic?|e\.s\.i\.?)\b/i }),
  Object.freeze({ key: 'pt', label: 'Professional tax', field: 'pt_payable', test: /\b(p\.?t\.?|prof(essional)?\.?\s*tax)\b/i }),
  Object.freeze({ key: 'lwf', label: 'LWF', field: 'lwf_payable', test: /\b(lwf|labou?r\s*welfare(\s*fund)?)\b/i }),
]);
export function gaIntStatutoryOf(component) {
  const text = `${component?.label ?? ''} ${String(component?.code ?? '').replace(/^ADJ:\S*/, '')}`;
  return GA_INT_STATUTORY.find(s => s.test.test(text)) ?? null;
}

const RUN_FIELDS = ['basic', 'ot_amount', 'holiday_amount', 'misc_earning', 'bonus', 'adj_earnings', 'gross', 'misc_deduction', 'adj_deductions',
  'loan_recovery', 'advance_recovery', 'total_deductions', 'paid_separately', 'net', 'payable', 'rounding'];

// A finalised run's totals: every money field summed over its lines (contractors' gross apart), the statutory deductions and employer
// contributions found in the breakdowns, by head. PURE.
export function gaPayrollTotals(lines) {
  const t = Object.fromEntries(RUN_FIELDS.map(f => [f, 0]));
  t.contract_gross = 0;
  t.people = lines.length;
  const statutory = Object.fromEntries(GA_INT_STATUTORY.map(s => [s.key, 0]));
  const employer = Object.fromEntries(GA_INT_STATUTORY.map(s => [s.key, 0]));
  let employerOther = 0;
  for (const l of lines) {
    for (const f of RUN_FIELDS) t[f] += gaIntPaise(l[f]);
    if (l.worker_type === 'contractor') t.contract_gross += gaIntPaise(l.gross);
    for (const c of Array.isArray(l.breakdown) ? l.breakdown : []) {
      const head = gaIntStatutoryOf(c);
      const amount = gaIntTextPaise(c.amount);
      if (c.kind === 'deduction' && head) statutory[head.key] += amount;
      else if (c.kind === 'employer') { if (head) employer[head.key] += amount; else employerOther += amount; }
    }
  }
  return { ...t, statutory, employer, employer_other: employerOther };
}

export const gaSourcePayrollRuns = Object.freeze({
  type: 'hr.run',
  label: 'Payroll runs',
  module: 'HR & Payroll',
  voucher_type: 'journal',
  identity: 'id',
  entity: false,
  needs_confirmation: true,
  valuation: 'Totals by component as HR computed them; PF, ESI, PT and LWF are read from the deductions that carry those names (confirm the heads).',
  about: 'Each finalised payroll month becomes one journal of totals: salaries and wages debited; salaries payable, recoveries and the '
    + 'statutory dues (PF, ESI, PT, LWF) credited. No person\'s pay is shown.',
  fields: Object.freeze([
    { key: 'salary_expense', kind: 'ledger', label: 'Salaries & wages', required: true, hint: 'Direct or Indirect Expenses' },
    { key: 'contract_expense', kind: 'ledger', label: "Contractors' pay", hint: 'Leave empty to use Salaries & wages' },
    { key: 'overtime_expense', kind: 'ledger', label: 'Overtime', hint: 'Leave empty to use Salaries & wages' },
    { key: 'bonus_expense', kind: 'ledger', label: 'Bonus', hint: 'Leave empty to use Salaries & wages' },
    { key: 'salary_payable', kind: 'ledger', label: 'Salaries payable', required: true, hint: 'Current Liabilities' },
    { key: 'staff_advances', kind: 'ledger', label: 'Staff advances', required: 'when_used', hint: 'Loans & Advances (Asset)' },
    { key: 'staff_loans', kind: 'ledger', label: 'Staff loans', required: 'when_used', hint: 'Loans & Advances (Asset)' },
    { key: 'other_recoveries', kind: 'ledger', label: 'Other recoveries (misc deductions)', required: 'when_used', hint: 'Indirect Incomes, or a liability' },
    { key: 'pf_payable', kind: 'ledger', label: 'PF payable', required: 'when_used', hint: 'Duties & Taxes or Current Liabilities' },
    { key: 'esi_payable', kind: 'ledger', label: 'ESI payable', required: 'when_used', hint: 'Duties & Taxes or Current Liabilities' },
    { key: 'pt_payable', kind: 'ledger', label: 'Professional tax payable', required: 'when_used', hint: 'Duties & Taxes' },
    { key: 'lwf_payable', kind: 'ledger', label: 'LWF payable', required: 'when_used', hint: 'Duties & Taxes or Current Liabilities' },
    { key: 'employer_contribution', kind: 'ledger', label: "Employer's contributions", required: 'when_used', hint: 'Expenses (when HR carries them)' },
    { key: 'paid_separately', kind: 'ledger', label: 'Paid separately (outside payroll)', required: 'when_used', hint: 'Where that money was booked' },
    { key: 'round_off', kind: 'ledger', label: 'Round off', required: 'when_used', hint: 'Indirect Expenses or Indirect Incomes' },
  ]),

  async load(ctx, window) {
    const byIds = Array.isArray(window.ids);
    const runs = await ctx.read(
      `SELECT r.id, r.month, r.status, to_char(r.finalised_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS finalised_on
         FROM hr.runs r
        WHERE ${byIds ? 'r.id::text = ANY($1::text[])' : 'r.month >= substr($1::text, 1, 7) AND r.month <= substr($2::text, 1, 7)'}
        ORDER BY r.month`, byIds ? [window.ids.map(String)] : [window.from, window.to]);
    const inWindow = byIds ? runs : runs.filter(r => { const day = gaIntMonthEnd(r.month); return day >= window.from && day <= window.to; });
    if (!inWindow.length) return [];
    const lines = await ctx.read(
      `SELECT rl.run_id, p.worker_type, ${RUN_FIELDS.map(f => `rl.${f}`).join(', ')}, rl.breakdown
         FROM hr.run_lines rl JOIN hr.people p ON p.id = rl.person_id WHERE rl.run_id = ANY($1::int[]) ORDER BY rl.id`, [inWindow.map(r => r.id)]);
    const byRun = new Map(inWindow.map(r => [r.id, []]));
    for (const l of lines) byRun.get(l.run_id).push(l);
    return inWindow.map(r => gaPayrollRunDoc(r, byRun.get(r.id)));
  },

  async build(doc, ctx) {
    const t = doc.data.totals;
    const what = `Payroll for ${gaIntMonthName(doc.data.month)}`;
    if (t.employer_other) {
      throw gaIntProblem(`${what} carries employer contributions of ${gaFormatINR(t.employer_other)} that name no statutory head (PF, ESI, PT or `
        + 'LWF), so there is no payable to credit them to. Ask HR to name them, then run again.');
    }
    const salary = gaIntLedger(ctx, 'salary_expense', 'salaries and wages');
    const pick = field => (Number.isInteger(ctx.mapping?.[field]) ? ctx.mapping[field] : salary);
    const lines = [];
    const ot = Number.isInteger(ctx.mapping?.overtime_expense) ? t.ot_amount : 0;
    const bonus = Number.isInteger(ctx.mapping?.bonus_expense) ? t.bonus : 0;
    const contract = Number.isInteger(ctx.mapping?.contract_expense) ? t.contract_gross : 0;
    lines.push(...gaIntSigned(salary, t.gross - ot - bonus - contract, { narration: `Gross pay, ${t.people} people` }));
    if (contract) lines.push(...gaIntSigned(pick('contract_expense'), contract, { narration: "Contractors' pay" }));
    if (ot) lines.push(...gaIntSigned(pick('overtime_expense'), ot, { narration: 'Overtime' }));
    if (bonus) lines.push(...gaIntSigned(pick('bonus_expense'), bonus, { narration: 'Bonus' }));
    const employer = GA_INT_STATUTORY.reduce((s, h) => s + t.employer[h.key], 0);
    if (employer) lines.push(...gaIntSigned(gaIntLedger(ctx, 'employer_contribution', "employer's contributions"), employer, { narration: "Employer's contributions" }));
    if (t.rounding) lines.push(...gaIntSigned(gaIntLedger(ctx, 'round_off', 'the rounding of the amount payable'), t.rounding, { narration: 'Rounding of pay' }));
    lines.push(...gaIntSigned(gaIntLedger(ctx, 'salary_payable', 'salaries payable'), -t.payable, { narration: 'Payable to the people' }));
    if (t.advance_recovery) lines.push(gaIntCr(gaIntLedger(ctx, 'staff_advances', `the advances recovered (${gaFormatINR(t.advance_recovery)})`), t.advance_recovery, { narration: 'Advances recovered' }));
    if (t.loan_recovery) lines.push(gaIntCr(gaIntLedger(ctx, 'staff_loans', `the loan instalments recovered (${gaFormatINR(t.loan_recovery)})`), t.loan_recovery, { narration: 'Loan instalments recovered' }));
    let statutory = 0;
    for (const h of GA_INT_STATUTORY) {
      const due = t.statutory[h.key] + t.employer[h.key];
      statutory += t.statutory[h.key];
      if (due) lines.push(gaIntCr(gaIntLedger(ctx, h.field, `${h.label} (${gaFormatINR(due)})`), due, { narration: `${h.label} payable` }));
    }
    const other = t.misc_deduction + t.adj_deductions - statutory;
    if (other < 0) throw gaIntProblem(`${what}: the statutory deductions found (${gaFormatINR(statutory)}) are more than the deductions HR recorded.`);
    if (other) lines.push(gaIntCr(gaIntLedger(ctx, 'other_recoveries', `the other deductions (${gaFormatINR(other)})`), other, { narration: 'Other recoveries' }));
    if (t.paid_separately) lines.push(gaIntCr(gaIntLedger(ctx, 'paid_separately', `the pay paid separately (${gaFormatINR(t.paid_separately)})`), t.paid_separately, { narration: 'Paid outside this payroll' }));
    gaIntBalanced(lines, what);
    return {
      voucher_type: 'journal', voucher_date: doc.date, reference: `Payroll ${doc.data.month}`, party_ledger_id: null,
      narration: `${what}: ${t.people} ${t.people === 1 ? 'person' : 'people'}${doc.data.finalised_on ? `, finalised ${doc.data.finalised_on}` : ''}`
        + ' — totals from HR & Payroll',
      lines, taxes: [], allocation_plan: null,
    };
  },
});

// One payroll run as the engine reads it. PURE.
export function gaPayrollRunDoc(r, lines) {
  const totals = gaPayrollTotals(lines);
  return {
    source_id: String(r.id), date: gaIntMonthEnd(r.month), amount_paise: totals.gross, party: null, doc_ref: `Payroll ${r.month}`,
    doc_url: `/hr?tab=payroll&month=${r.month}`, summary: `${gaIntMonthName(r.month)} · ${totals.people} ${totals.people === 1 ? 'person' : 'people'}`,
    gone: r.status === 'finalised' ? null : 'not_finalised',
    skip: r.status === 'finalised' && totals.gross === 0 ? 'Nothing to post: the run pays nothing.' : null,
    fingerprint: gaIntFingerprint(['hr.run', r.month, RUN_FIELDS.map(f => totals[f]), totals.contract_gross, totals.people,
      GA_INT_STATUTORY.map(h => [totals.statutory[h.key], totals.employer[h.key]]), totals.employer_other]),
    data: { id: r.id, month: r.month, finalised_on: r.finalised_on, totals },
  };
}

// ── Payment batches ──────────────────────────────────────────────────────────────────────────

export const gaSourcePaymentBatches = Object.freeze({
  type: 'hr.payment_batch',
  label: 'Salary payment batches',
  module: 'HR & Payroll',
  voucher_type: 'payment',
  identity: 'id',
  entity: false,
  needs_confirmation: false,
  valuation: null,
  about: "Each confirmed payment batch of a payroll run becomes a payment voucher: salaries payable debited, the pay channel's bank or "
    + 'cash credited.',
  fields: Object.freeze([
    { key: 'salary_payable', kind: 'ledger', label: 'Salaries payable', required: true, hint: 'The ledger the payroll run credits' },
    { key: 'channel_ledgers', kind: 'ledger_map', label: "Each pay channel's bank or cash ledger", keys_from: 'pay_channels', bank_cash: true,
      hint: 'HR & Payroll › Settings names the channels' },
    { key: 'paid_from', kind: 'ledger', label: 'Any other channel', required: 'when_used', bank_cash: true, hint: 'A bank or cash ledger' },
  ]),

  async load(ctx, window) {
    const day = "COALESCE(to_char(b.paid_on, 'YYYY-MM-DD'), to_char(b.confirmed_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD'), to_char(b.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD'))";
    const byIds = Array.isArray(window.ids);
    const rows = await ctx.read(
      `SELECT b.id, b.run_id, b.batch_no, b.pay_channel, b.count, b.total, b.status, b.reference, ${day} AS day, r.month,
              c.label AS channel_label, c.kind AS channel_kind
         FROM hr.payment_batches b JOIN hr.runs r ON r.id = b.run_id LEFT JOIN hr.pay_channels c ON c.code = b.pay_channel
        WHERE ${byIds ? 'b.id::text = ANY($1::text[])' : `${day} >= $1::text AND ${day} <= $2::text`}
        ORDER BY day, b.id`, byIds ? [window.ids.map(String)] : [window.from, window.to]);
    return rows.map(gaPaymentBatchDoc);
  },

  async build(doc, ctx) {
    const d = doc.data;
    const what = `Payment batch ${d.batch_no ?? d.id}`;
    const bank = gaIntMappedLedger(ctx, 'channel_ledgers', d.pay_channel, 'paid_from', `the ${d.channel_label ?? d.pay_channel} pay channel`);
    const lines = gaIntBalanced([
      gaIntCr(bank, d.total_paise, { narration: `${d.channel_label ?? d.pay_channel}${d.reference ? ` ${d.reference}` : ''}` }),
      gaIntDr(gaIntLedger(ctx, 'salary_payable', 'salaries payable'), d.total_paise, { narration: `${d.count} ${d.count === 1 ? 'person' : 'people'}` }),
    ], what);
    return {
      voucher_type: 'payment', voucher_date: d.day, reference: d.batch_no ?? `Batch ${d.id}`, party_ledger_id: null,
      narration: `Salaries paid — ${gaIntMonthName(d.month)} payroll, ${d.batch_no ?? `batch ${d.id}`} by ${d.channel_label ?? d.pay_channel}, `
        + `${d.count} ${d.count === 1 ? 'person' : 'people'}${d.reference ? `, ref ${d.reference}` : ''} — from HR & Payroll`,
      lines, taxes: [], allocation_plan: null,
    };
  },
});

// One payment batch as the engine reads it. PURE.
export function gaPaymentBatchDoc(r) {
  const total = gaIntPaise(r.total);
  return {
    source_id: String(r.id), date: r.day, amount_paise: total, party: null, doc_ref: r.batch_no ?? `Batch ${r.id}`,
    doc_url: `/hr?tab=payroll&month=${r.month}`, summary: `${gaIntMonthName(r.month)} · ${r.channel_label ?? r.pay_channel} · ${r.count} ${r.count === 1 ? 'person' : 'people'}`,
    gone: r.status === 'confirmed' ? null : 'not_confirmed',
    skip: r.status === 'confirmed' && total === 0 ? 'Nothing to post: the batch pays ₹0.00.' : null,
    fingerprint: gaIntFingerprint(['hr.payment_batch', r.batch_no ?? r.id, r.run_id, r.pay_channel, total, r.count, r.day, r.reference ?? '']),
    data: { id: r.id, batch_no: r.batch_no, month: r.month, pay_channel: r.pay_channel, channel_label: r.channel_label, count: r.count,
      total_paise: total, reference: r.reference, day: r.day },
  };
}

// ── Advances ─────────────────────────────────────────────────────────────────────────────────

export const gaSourceAdvances = Object.freeze({
  type: 'hr.advance',
  label: 'Staff advances',
  module: 'HR & Payroll',
  voucher_type: 'payment',
  identity: 'id',
  entity: false,
  needs_confirmation: false,
  valuation: null,
  about: 'Advances given to staff, recovered by hand, waived or adjusted, one voucher each, the person named by HR code. Recoveries '
    + 'through payroll are in the payroll run; opening balances are skipped.',
  fields: Object.freeze([
    { key: 'staff_advances', kind: 'ledger', label: 'Staff advances', required: true, hint: 'Loans & Advances (Asset)' },
    { key: 'paid_from', kind: 'ledger', label: 'Advances paid from', required: 'when_used', bank_cash: true, hint: 'Usually Cash' },
    { key: 'received_into', kind: 'ledger', label: 'Recoveries received into', required: 'when_used', bank_cash: true, hint: 'Usually Cash' },
    { key: 'written_off', kind: 'ledger', label: 'Advances written off', required: 'when_used', hint: 'Indirect Expenses' },
    { key: 'adjustment_ledger', kind: 'ledger', label: 'Advance adjustments', required: 'when_used', hint: 'To confirm with the CA' },
  ]),

  async load(ctx, window) {
    const day = "to_char(a.txn_date, 'YYYY-MM-DD')";
    const byIds = Array.isArray(window.ids);
    const rows = await ctx.read(
      `SELECT a.id, a.person_id, ${day} AS day, a.kind, a.amount, a.run_id, a.source, p.code AS person_code
         FROM hr.advance_txns a JOIN hr.people p ON p.id = a.person_id
        WHERE ${byIds ? 'a.id::text = ANY($1::text[])' : `${day} >= $1::text AND ${day} <= $2::text`}
        ORDER BY day, a.id`, byIds ? [window.ids.map(String)] : [window.from, window.to]);
    return rows.map(gaAdvanceDoc);
  },

  async build(doc, ctx) {
    const d = doc.data;
    const what = `Advance ${d.id} (${d.person_code})`;
    const advances = gaIntLedger(ctx, 'staff_advances', 'staff advances');
    const amount = d.amount_paise;
    let type = 'journal';
    let lines;
    if (d.kind === 'given') {
      type = 'payment';
      lines = [gaIntCr(gaIntLedger(ctx, 'paid_from', 'advances paid out'), amount, { narration: 'Advance paid' }), gaIntDr(advances, amount, { narration: d.person_code })];
    } else if (d.kind === 'recovered') {
      type = 'receipt';
      lines = [gaIntDr(gaIntLedger(ctx, 'received_into', 'advances repaid'), amount, { narration: 'Advance repaid' }), gaIntCr(advances, amount, { narration: d.person_code })];
    } else if (d.kind === 'waived') {
      lines = [gaIntDr(gaIntLedger(ctx, 'written_off', 'advances written off'), amount, { narration: 'Advance waived' }), gaIntCr(advances, amount, { narration: d.person_code })];
    } else if (d.kind === 'adjustment') {
      lines = [gaIntDr(advances, amount, { narration: d.person_code }), gaIntCr(gaIntLedger(ctx, 'adjustment_ledger', 'advance adjustments'), amount, { narration: 'Advance adjusted' })];
    } else {
      throw gaIntProblem(`${what} is of a kind (${d.kind}) General Accounting does not post.`);
    }
    gaIntBalanced(lines, what);
    const word = { given: 'given to', recovered: 'repaid by', waived: 'waived for', adjustment: 'adjusted for' }[d.kind];
    return {
      voucher_type: type, voucher_date: d.day, reference: `HR advance ${d.id}`, party_ledger_id: null,
      narration: `Staff advance ${word} ${d.person_code} — from HR & Payroll`, lines, taxes: [], allocation_plan: null,
    };
  },
});

// One advance transaction as the engine reads it. Opening balances and recoveries through payroll are skipped. PURE.
export function gaAdvanceDoc(r) {
  const amount = gaIntPaise(r.amount);
  const throughPayroll = r.kind === 'recovered' && r.run_id != null;
  return {
    source_id: String(r.id), date: r.day, amount_paise: amount, party: r.person_code, doc_ref: `Advance ${r.id}`, doc_url: '/hr?tab=loans',
    summary: `${r.kind} · ${r.person_code}${r.run_id != null ? ' · payroll' : ''}`,
    gone: null,
    skip: r.kind === 'opening' ? 'An opening balance: the opening balances brought it over.'
      : throughPayroll ? "Recovered through payroll: the payroll run's voucher credits Staff advances with it." : null,
    fingerprint: gaIntFingerprint(['hr.advance', r.id, r.person_id, r.day, r.kind, amount, r.run_id ?? null]),
    data: { id: r.id, person_code: r.person_code, kind: r.kind, amount_paise: amount, day: r.day, run_id: r.run_id },
  };
}
