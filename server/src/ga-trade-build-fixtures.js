// General Accounting — its own invoicing (plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Tasks 6, 9, 10): the facts a pure build
// test hands gaArapBuild, as gaArapContext and gaTradeFacts would read them. Not a *.test.js, and no app code imports it. Every party, item,
// GSTIN, figure and rule here is invented. Book CI is in state 03 (intra-state is 03, everything else interstate).
import { gaGstinCheckChar } from './ga-tax-in.js';

export const gstinOf = (state, pan) => `${state}${pan}1Z${gaGstinCheckChar(`${state}${pan}1Z`)}`;
export const G = Object.freeze({
  pharma02: gstinOf('02', 'AAACD1234E'), pharma06: gstinOf('06', 'AAACD1234E'), bluepeak03: gstinOf('03', 'AAKFB5678R'),
  greyleaf03: gstinOf('03', 'AABCG4321T'), greyleaf06: gstinOf('06', 'AABCG4321T'),
});
export const L = Object.freeze({
  pharma: 1, bluepeak: 2, greyleaf: 3, salesInter: 10, salesLocal: 11, salesReturns: 12, purchases: 13, purchaseReturns: 14, freight: 15,
  packing: 16, roundOff: 17, outCgst: 20, outSgst: 21, outIgst: 22, inCgst: 23, inSgst: 24, inIgst: 25,
});
export const ERP = Object.freeze({ pharma: 501, bluepeak: 502, greyleaf: 601, carton1: 701, carton2: 702, label1: 703, oldCarton: 704, ink: 801, board: 802, die: 901 });

const ledger = (id, name, extra = {}) => [id, {
  id, name, code: null, group_id: 1, group_name: 'Demo', nature: 'income', active: true, manual_entry: true, party_type: null, party_id: null,
  tax_role: null, gstin: null, pan: null, state_code: null, credit_days: null, credit_limit_paise: null, tds_rule_key: null, tags: [],
  default_dims: {}, side: null, is_bank_cash: false, msme: { is_msme: false, category: null, udyam: null }, gst_follows_goods: false, ...extra,
}];
const gstRule = (id, prefix, rate) => ({
  id, area: 'gst_rate', rule_key: `IN.GST.RATE.${prefix}`, version: 1, title: `GST on ${prefix} (test)`, params: { hsn_prefixes: [prefix], rate },
  effective_from: '2025-04-01', effective_to: null, status: 'active',
});
const item = (source, id, code, name, kind, extra = {}) => [`${source}:${id}`, {
  source, id, code, name, party_item_code: null, kind, customer_id: null, active: true, erp_hsn: null, erp_unit: null, ...extra,
}];

// The facts of book CI on 15 Jan 2027, with `over` on top (a Map or an object replaces the fixture's whole).
export function ctxOf(over = {}) {
  return {
    date: '2027-01-15',
    book: { id: 1, code: 'CI', name: 'Colour Demo', books_begin: '2027-01-01', state_code: '03', state_name: 'Punjab', state_source: 'tax_profile',
      gstin: gstinOf('03', 'AAACC1111C'), pan: 'AAACC1111C', legal_name: 'Colour Demo', address: null, city: null, state_label: 'Punjab' },
    ledgers: new Map([
      ledger(L.pharma, 'Demo Pharma Ltd (Demo)', { side: 'receivable', gstin: G.pharma02, state_code: '02', credit_days: 30, party_type: 'customer', party_id: ERP.pharma }),
      ledger(L.bluepeak, 'Bluepeak Labs (Demo)', { side: 'receivable', gstin: G.bluepeak03, state_code: '03', party_type: 'customer', party_id: ERP.bluepeak }),
      ledger(L.greyleaf, 'Greyleaf Boards (Demo)', { side: 'payable', gstin: G.greyleaf03, state_code: '03', credit_days: 30, party_type: 'vendor', party_id: ERP.greyleaf }),
      ledger(L.salesInter, 'Sales Interstate (Demo)'), ledger(L.salesLocal, 'Sales Local (Demo)'), ledger(L.salesReturns, 'Sales Returns (Demo)'),
      ledger(L.purchases, 'Purchases (Demo)', { nature: 'expense' }), ledger(L.purchaseReturns, 'Purchase Returns (Demo)', { nature: 'expense' }),
      ledger(L.freight, 'Freight Outward (Demo)', { gst_follows_goods: true }), ledger(L.packing, 'Packing Charges (Demo)'),
      ledger(L.roundOff, 'Round Off (Demo)', { nature: 'expense' }),
      ledger(L.outCgst, 'Output CGST (Demo)', { tax_role: 'output_cgst' }), ledger(L.outSgst, 'Output SGST (Demo)', { tax_role: 'output_sgst' }),
      ledger(L.outIgst, 'Output IGST (Demo)', { tax_role: 'output_igst' }), ledger(L.inCgst, 'Input CGST (Demo)', { tax_role: 'input_cgst' }),
      ledger(L.inSgst, 'Input SGST (Demo)', { tax_role: 'input_sgst' }), ledger(L.inIgst, 'Input IGST (Demo)', { tax_role: 'input_igst' }),
    ]),
    taxLedgers: { output_cgst: L.outCgst, output_sgst: L.outSgst, output_igst: L.outIgst, input_cgst: L.inCgst, input_sgst: L.inSgst, input_igst: L.inIgst },
    roundOffLedgerId: L.roundOff,
    rules: { gst: [gstRule(1, '4819', 5), gstRule(2, '4821', 18), gstRule(3, '9967', 18), gstRule(4, '4810', 18), gstRule(5, '3215', 18)], tds: [], tcs: [] },
    certificates: [],
    party: null,
    against: null,
    items: new Map([
      item('product', ERP.carton1, 'DEMO-CTN-110', 'Carton DP-110 (Demo)', 'carton', { customer_id: ERP.pharma, party_item_code: 'DP-110' }),
      item('product', ERP.carton2, 'DEMO-CTN-220', 'Carton DP-220 (Demo)', 'carton', { customer_id: ERP.pharma, party_item_code: 'DP-220' }),
      item('product', ERP.label1, 'DEMO-LBL-01', 'Label BL-01 (Demo)', 'label', { customer_id: ERP.bluepeak }),
      item('product', ERP.oldCarton, 'DEMO-CTN-OLD', 'Carton DP-OLD (Demo)', 'carton', { customer_id: ERP.pharma, active: false }),
      item('material', ERP.ink, 'MAT-DEMO-2', 'Demo Ink Black (Demo)', 'ink', { erp_unit: 'kg' }),
      item('material', ERP.board, 'MAT-DEMO-1', 'Demo Board 300 GSM (Demo)', 'board', { erp_hsn: '48109900', erp_unit: 'sheets' }),
      item('tool', ERP.die, 'DIE-DEMO-9001', 'Die 9001 (Demo)', 'die'),
    ]),
    trade: {
      defaults: [
        { item_source: 'product', item_kind: 'carton', hsn_sac: '48192090', unit: 'NOS', uqc: 'NOS' },
        { item_source: 'product', item_kind: 'label', hsn_sac: '48211020', unit: 'NOS', uqc: 'NOS' },
        { item_source: 'material', item_kind: 'ink', hsn_sac: '32151990', unit: 'KG', uqc: 'KGS' },
      ],
      overrides: new Map(),
      hsnUqc: new Map(),
      rules: [
        { id: 1, purpose: 'sales', supply: 'inter', gst_rate_e4: null, ledger_id: L.salesInter, active: true },
        { id: 2, purpose: 'sales', supply: 'intra', gst_rate_e4: null, ledger_id: L.salesLocal, active: true },
        { id: 3, purpose: 'sales_return', supply: null, gst_rate_e4: null, ledger_id: L.salesReturns, active: true },
        { id: 4, purpose: 'purchase', supply: null, gst_rate_e4: null, ledger_id: L.purchases, active: true },
        { id: 5, purpose: 'purchase_return', supply: null, gst_rate_e4: null, ledger_id: L.purchaseReturns, active: true },
      ],
    },
    orderLines: new Map(),
    againstLines: new Map(),
    switchFrom: null,
    ...over,
  };
}

// The lines of a form, as a screen sends them.
export const carton = (qty, rate, extra = {}) => ({ item: { source: 'product', id: ERP.carton1 }, description: 'Batch AB12', qty, rate, ...extra });
export const ledgerLine = (ledgerId, hsn, amountPaise, extra = {}) => ({ ledger_id: ledgerId, description: 'Demo line', hsn_sac: hsn, amount_paise: amountPaise, ...extra });

// A sales invoice to Demo Pharma (state 02, so IGST) of ledger lines only, as every form was before own invoicing.
export const LEDGER_ONLY_FORM = Object.freeze({
  party_ledger_id: L.pharma, date: '2027-01-15',
  lines: [{ ledger_id: L.salesInter, description: 'Printed carton (Demo)', hsn_sac: '48192090', qty: '1000', unit: 'NOS', rate: '2.45' },
    { ledger_id: L.packing, description: 'Packing (Demo)', hsn_sac: '998540', amount_paise: 150000, gst_rate: '18', rate_confirmed: true }],
});
// A purchase bill from Greyleaf (state 03, so CGST and SGST) of ledger lines only.
export const LEDGER_ONLY_BILL = Object.freeze({
  party_ledger_id: L.greyleaf, date: '2027-01-15', bill_ref: 'GB/101', bill_date: '2027-01-14',
  lines: [{ ledger_id: L.purchases, description: 'Board (Demo)', hsn_sac: '48109900', qty: '500', unit: 'sheets', rate: '12.5' }],
});
// What a build says, without the keys of the items it gained: the lines, the tax rows, the totals, the warnings and the problems.
export const pick = b => ({ lines: b.lines, taxes: b.taxes, totals: b.totals, warnings: b.warnings, problems: b.problems });
