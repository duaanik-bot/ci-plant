// General Accounting — ERP sources: stock consumed, wastage, and finished goods from production (design 2026-11-20 §8.4; master §4
// row A "Warehouse, Production, Shop floor").
//
// The stock ledger (stock_movements) is the ERP's own record of every quantity that moves. Three kinds of movement change what the
// books hold, and each posts as ONE journal per plant DAY (the day's movements together, the way a stock journal is kept), and only
// for a day that is over — a day still running would change after it was posted:
//
//   stock.consumption     board and materials issued to production (type 'consumption'): Dr Materials consumed, Cr Stock
//   stock.wastage         materials written off as waste (type 'wastage'):               Dr Wastage,           Cr Stock
//   production.fg_receipt finished cartons received from production (type 'fg_receipt' from a job card):
//                                                                                        Dr Finished goods,    Cr Cost of production
//
// Valuation (configuration, needs a professional's confirmation, and the rule says so):
//   • materials at the rate of the GRN the batch came in on (its PO line's rate less discount), else the material's standard rate, else
//     its last purchase rate; a movement with none of them makes its day a problem;
//   • finished goods at the rule's standard rate per 1,000 pieces (the FG rule is off until someone sets it, like every rule).
// A movement back into stock (a return: positive quantity on a consumption) counts against the day's issues. A day's source key is the
// day itself ('2026-11-05'); the fingerprint covers every movement of the day, so a movement added, changed or deleted afterwards makes
// the posted day an exception, to reverse and post again.

import { plantDateStr } from '../plant-calendar.js';
import { gaIntBalanced, gaIntFingerprint, gaIntLedger, gaIntPaise, gaIntPlantDay, gaIntProblem, gaIntSigned } from './common.js';
import { GA_INT_MATERIAL_CATEGORIES } from './grn-receipts.js';
import { gaFormatINR } from '../../../client/src/lib/general-accounting/money.js';

const DAY = gaIntPlantDay('sm.created_at');

// The material movements of one type, for the days in the window or the days asked for, each with the rate it is valued at.
async function gaMaterialMoves(ctx, type, window) {
  const byDays = Array.isArray(window.ids);
  return ctx.read(
    `SELECT sm.id, sm.material_id, sm.qty, ${DAY} AS day, m.name AS material_name, m.category, m.unit, m.std_rate, m.last_rate,
            pl.rate AS grn_rate, pl.discount_pct
       FROM stock_movements sm JOIN materials m ON m.id = sm.material_id
       LEFT JOIN stock_batches b ON b.id = sm.batch_id
       LEFT JOIN grns g ON g.id = b.grn_id
       LEFT JOIN po_lines pl ON pl.id = g.po_line_id
      WHERE sm.type = $1 AND sm.material_id IS NOT NULL
        AND ${byDays ? `${DAY} = ANY($2::text[])` : `${DAY} >= $2::text AND ${DAY} <= $3::text`}
      ORDER BY day, sm.id`, byDays ? [type, window.ids.map(String)] : [type, window.from, window.to]);
}

// A material movement's rate and where it came from: the batch's GRN rate less discount, else standard, else last; null for none. PURE.
export function gaMoveRate(m) {
  if (m.grn_rate != null && m.grn_rate > 0) return { rate: m.grn_rate * (1 - (Number(m.discount_pct) || 0) / 100), basis: 'grn' };
  if (m.std_rate != null && m.std_rate > 0) return { rate: m.std_rate, basis: 'standard' };
  if (m.last_rate != null && m.last_rate > 0) return { rate: m.last_rate, basis: 'last' };
  return { rate: null, basis: null };
}

// One day's material movements as one document. The value is what LEFT stock (an issue, quantity below zero, counts positive; a return
// negative), per stock ledger category. A day that is not over yet is skipped. PURE but for `today`.
export function gaMaterialDayDoc(type, day, moves, today) {
  const valued = moves.map(m => {
    const { rate, basis } = gaMoveRate(m);
    return { ...m, rate, basis, value_paise: rate == null ? null : gaIntPaise(-m.qty * rate) };
  });
  const missing = valued.filter(m => m.rate == null);
  const value = valued.reduce((s, m) => s + (m.value_paise ?? 0), 0);
  const word = type === 'stock.wastage' ? 'wastage' : 'issues';
  return {
    source_id: day, date: day, amount_paise: value, party: null, doc_ref: `${type === 'stock.wastage' ? 'Wastage' : 'Issues'} ${day}`,
    doc_url: '/inventory', summary: `${moves.length} ${moves.length === 1 ? word.replace(/s$/, '') : word} · ${[...new Set(moves.map(m => m.material_name))].length} materials`,
    gone: null,
    skip: day >= today ? 'The day is not over yet: it posts once it is.' : missing.length === 0 && value === 0 ? 'Nothing to post: the day nets to ₹0.00.' : null,
    fingerprint: gaIntFingerprint([type, day, valued.map(m => [m.id, m.material_id, m.qty, m.rate == null ? null : Number(m.rate.toFixed(6))])]),
    data: { type, day, moves: valued, missing: missing.map(m => m.material_name) },
  };
}

function gaMaterialSource({ type, label, debitField, debitLabel, debitHint, about, movement }) {
  return Object.freeze({
    type, label, module: 'Warehouse', voucher_type: 'journal', identity: 'key', entity: false, needs_confirmation: true,
    valuation: "The rate of the GRN the batch came in on (less its discount), else the material's standard rate, else its last rate.",
    about,
    fields: Object.freeze([
      { key: debitField, kind: 'ledger', label: debitLabel, required: true, hint: debitHint },
      { key: 'inventory_ledger', kind: 'ledger', label: 'Stock (inventory)', required: true, hint: 'A ledger under Stock-in-Hand' },
      { key: 'inventory_by_category', kind: 'ledger_map', label: 'A stock ledger for a material category', keys: GA_INT_MATERIAL_CATEGORIES, hint: 'Optional' },
    ]),
    async load(ctx, window) {
      const moves = await gaMaterialMoves(ctx, movement, window);
      const days = new Map();
      for (const m of moves) { if (!days.has(m.day)) days.set(m.day, []); days.get(m.day).push(m); }
      const today = ctx.today ?? plantDateStr();
      return [...days].map(([day, list]) => gaMaterialDayDoc(type, day, list, today));
    },
    async build(doc, ctx) {
      const d = doc.data;
      const what = `${label} of ${d.day}`;
      if (d.missing.length) {
        throw gaIntProblem(`${what}: ${[...new Set(d.missing)].join(', ')} ${d.missing.length === 1 ? 'has' : 'have'} no rate (no GRN rate, no standard `
          + 'or last rate). Set a standard rate in Masters › Materials, then run again.');
      }
      const debit = gaIntLedger(ctx, debitField, debitLabel.toLowerCase());
      const byCategory = ctx.mapping?.inventory_by_category;
      const stockOf = m => (byCategory && Number.isInteger(byCategory[m.category]) ? byCategory[m.category] : gaIntLedger(ctx, 'inventory_ledger', 'stock'));
      const perStock = new Map();
      for (const m of d.moves) perStock.set(stockOf(m), (perStock.get(stockOf(m)) ?? 0) + m.value_paise);
      const total = [...perStock.values()].reduce((s, v) => s + v, 0);
      const lines = gaIntBalanced([
        ...gaIntSigned(debit, total, { narration: `${d.moves.length} movements` }),
        ...[...perStock].flatMap(([ledger, value]) => gaIntSigned(ledger, -value, { narration: 'Out of stock' })),
      ], what);
      return {
        voucher_type: 'journal', voucher_date: d.day, reference: doc.doc_ref, party_ledger_id: null,
        narration: `${label} on ${d.day}: ${d.moves.length} ${d.moves.length === 1 ? 'movement' : 'movements'}, ${gaFormatINR(Math.abs(total))} — from the ERP stock ledger`,
        lines, taxes: [], allocation_plan: null,
      };
    },
  });
}

export const gaSourceStockConsumption = gaMaterialSource({
  type: 'stock.consumption', label: 'Materials issued to production', movement: 'consumption',
  debitField: 'consumption_ledger', debitLabel: 'Materials consumed', debitHint: 'Direct Expenses (or Purchase Accounts, as the CA prefers)',
  about: 'Board and materials issued to the floor, one journal a day: materials consumed debited and stock credited, at the batch\'s GRN rate.',
});

export const gaSourceStockWastage = gaMaterialSource({
  type: 'stock.wastage', label: 'Wastage', movement: 'wastage',
  debitField: 'wastage_ledger', debitLabel: 'Wastage', debitHint: 'Direct Expenses',
  about: 'Materials written off as waste from stock, one journal a day: wastage debited and stock credited. Scrap on the production floor '
    + 'is not posted again: the board it was cut from is already in the materials issued to the job.',
});

// ── Finished goods from production ────────────────────────────────────────────────────────────

// One day's finished-goods receipts from production as one document, at the rule's standard rate per 1,000 pieces (paise). PURE but for
// `today`.
export function gaFgDayDoc(day, moves, ratePer1000, today) {
  const pieces = moves.reduce((s, m) => s + m.qty, 0);
  const value = Number.isInteger(ratePer1000) && ratePer1000 > 0 ? Math.round((pieces * ratePer1000) / 1000) : null;
  return {
    source_id: day, date: day, amount_paise: value ?? 0, party: null, doc_ref: `FG ${day}`, doc_url: '/dispatch-invoice?tab=fg',
    summary: `${pieces.toLocaleString('en-IN')} pieces · ${[...new Set(moves.map(m => m.product_id))].length} products`,
    gone: null,
    skip: day >= today ? 'The day is not over yet: it posts once it is.' : value === 0 ? 'Nothing to post: the day nets to ₹0.00.' : null,
    fingerprint: gaIntFingerprint(['production.fg_receipt', day, ratePer1000 ?? null, moves.map(m => [m.id, m.product_id, m.qty])]),
    data: { day, pieces, value_paise: value, moves: moves.length },
  };
}

export const gaSourceFgReceipts = Object.freeze({
  type: 'production.fg_receipt',
  label: 'Finished goods from production',
  module: 'Production',
  voucher_type: 'journal',
  identity: 'key',
  entity: false,
  needs_confirmation: true,
  valuation: 'A standard rate per 1,000 pieces, set on the rule. Production costing (W2) will value it from the job cards.',
  about: 'Finished cartons received into stock from the floor, one journal a day at a standard rate: finished goods debited, cost of '
    + 'production credited. Off until a standard rate is confirmed.',
  fields: Object.freeze([
    { key: 'fg_ledger', kind: 'ledger', label: 'Finished goods (stock)', required: true, hint: 'A ledger under Stock-in-Hand' },
    { key: 'production_ledger', kind: 'ledger', label: 'Cost of production (absorbed)', required: true, hint: 'Direct Expenses' },
    { key: 'standard_rate', kind: 'rate_per_1000', label: 'Standard rate per 1,000 pieces', required: true, hint: 'To confirm with the CA' },
  ]),
  async load(ctx, window) {
    const byDays = Array.isArray(window.ids);
    const moves = await ctx.read(
      `SELECT sm.id, sm.product_id, sm.qty, ${DAY} AS day FROM stock_movements sm
        WHERE sm.type = 'fg_receipt' AND sm.ref_type = 'job_card' AND sm.product_id IS NOT NULL
          AND ${byDays ? `${DAY} = ANY($1::text[])` : `${DAY} >= $1::text AND ${DAY} <= $2::text`}
        ORDER BY day, sm.id`, byDays ? [window.ids.map(String)] : [window.from, window.to]);
    const days = new Map();
    for (const m of moves) { if (!days.has(m.day)) days.set(m.day, []); days.get(m.day).push(m); }
    const today = ctx.today ?? plantDateStr();
    return [...days].map(([day, list]) => gaFgDayDoc(day, list, ctx.mapping?.standard_rate, today));
  },
  async build(doc, ctx) {
    const d = doc.data;
    const what = `Finished goods of ${d.day}`;
    if (d.value_paise == null) throw gaIntProblem(`${what}: the rule has no standard rate per 1,000 pieces. Set it in Integrations › Rules.`);
    const fg = gaIntLedger(ctx, 'fg_ledger', 'finished goods');
    const made = gaIntLedger(ctx, 'production_ledger', 'cost of production');
    const lines = gaIntBalanced([
      ...gaIntSigned(fg, d.value_paise, { narration: `${d.pieces.toLocaleString('en-IN')} pieces at standard` }),
      ...gaIntSigned(made, -d.value_paise, { narration: 'Absorbed at standard' }),
    ], what);
    return {
      voucher_type: 'journal', voucher_date: d.day, reference: doc.doc_ref, party_ledger_id: null,
      narration: `Finished goods from production on ${d.day}: ${d.pieces.toLocaleString('en-IN')} pieces at the standard rate — from the ERP stock ledger`,
      lines, taxes: [], allocation_plan: null,
    };
  },
});
