// General Accounting — its own invoicing (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.3, §8.4, §8.6, §8.12,
// §8.18): the rules the screens and the server share. PURE, as arap.js is: no fetch, no pg, nothing imported, so it loads in the browser
// and in node as written.
//
//   gaItemTaxFill       an item line's HSN/SAC, unit as printed and UQC: the item's override, else the ERP item's own, else its kind's
//                       default, and for the UQC last the one the book's HSN code carries (§8.3). Never a GST rate: that stays GA's rules.
//   gaLedgerRuleFor     the ledger an item line posts to: purpose × supply × rate, the most particular rule winning, supply before rate (§8.4)
//   gaGoodsRate         the rate a charge that "follows the goods" takes: the goods' one rate, or the largest goods line's (§8.4)
//   gaOrderLineFigures  pending = ordered − billed − closed short, never below nothing, and what was billed over (§8.6)
//   gaDetailsEffective  a posted document's details with its audited dispatch updates on top, oldest first (§8.12)

export const GA_ITEM_SOURCES = Object.freeze(['product', 'material', 'tool']);
export const GA_TRADE_PURPOSES = Object.freeze(['sales', 'sales_return', 'purchase', 'purchase_return']);

// The transport details a dispatch update may change at any time after posting, and the address fields of the bill-to and ship-to it may
// change while no IRN or e-way bill is active (§8.12). Never a GSTIN, a state, the place of supply, a line, an amount or the tax.
export const GA_TRANSPORT_FIELDS = Object.freeze(['dispatched_through', 'transporter_id', 'vehicle_no', 'vehicle_type', 'lr_no', 'lr_date',
  'destination', 'distance_km']);
export const GA_ADDRESS_UPDATE_FIELDS = Object.freeze(['line1', 'line2', 'place', 'pin']);

// The ERP integration's sources that book what GA's own forms book (§8.18): turning one on beside the book's own entries of that kind would
// book the same sale or purchase twice.
export const GA_OWN_KINDS_OF_SOURCE = Object.freeze({
  'sales.invoice': Object.freeze(['sales_invoice']),
  'purchase.bill': Object.freeze(['purchase_bill']),
  'stock.grn': Object.freeze(['purchase_bill']),
});

const PURPOSES = Object.freeze({
  sales_invoice: 'sales', debit_note: 'sales', credit_note: 'sales_return', purchase_bill: 'purchase', vendor_debit_note: 'purchase_return',
});
const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
const given = v => v !== undefined && v !== null && v !== '';

// The key of an ERP item in a Map: 'product:7'.
export const gaItemKey = (source, id) => `${source}:${id}`;

// An item's kind, the key of its default: a product's type ('' for none), a material's category, a tool's family. An item that already
// carries its `kind` (the item lookup's answer) is read as it says.
export function gaItemKindKey(item) {
  if (item == null) return '';
  if (has(item, 'kind') && item.kind != null) return String(item.kind);
  if (item.source === 'product') return item.product_type == null ? '' : String(item.product_type);
  if (item.source === 'material') return item.category == null ? '' : String(item.category);
  if (item.source === 'tool') return item.family == null ? '' : String(item.family);
  return '';
}

// The UQC the book's HSN list carries for a code: the code's own, else the longest code in the list that the code starts with.
function uqcOfHsn(hsnUqc, hsn) {
  if (!given(hsn) || !(hsnUqc instanceof Map)) return null;
  if (given(hsnUqc.get(hsn))) return hsnUqc.get(hsn);
  let best = null;
  for (const [code, uqc] of hsnUqc) {
    if (given(uqc) && hsn.startsWith(code) && (best == null || code.length > best.code.length)) best = { code, uqc };
  }
  return best ? best.uqc : null;
}

// An item line's HSN/SAC, unit and UQC, each from the first that has it (§8.3): the item's override in this book; the ERP item's own (a
// material's HSN and unit: products and tools hold neither); the default of the item's kind in this book; and, for the UQC only, the UQC the
// book's HSN code carries. `from` says where each came from ('override', 'erp', 'kind', 'hsn'), or null when nothing had it.
export function gaItemTaxFill({ item, override = null, defaults = [], hsnUqc = new Map() } = {}) {
  const kind = gaItemKindKey(item);
  const dflt = (Array.isArray(defaults) ? defaults : []).find(d => d && d.item_source === item?.source && (d.item_kind ?? '') === kind) ?? null;
  const erp = { hsn_sac: item?.erp_hsn ?? null, unit: item?.erp_unit ?? null, uqc: null };
  const out = { hsn_sac: null, unit: null, uqc: null, from: { hsn_sac: null, unit: null, uqc: null } };
  for (const field of ['hsn_sac', 'unit', 'uqc']) {
    if (given(override?.[field])) { out[field] = override[field]; out.from[field] = 'override'; }
    else if (given(erp[field])) { out[field] = erp[field]; out.from[field] = 'erp'; }
    else if (given(dflt?.[field])) { out[field] = dflt[field]; out.from[field] = 'kind'; }
  }
  if (out.uqc == null) {
    const uqc = uqcOfHsn(hsnUqc, out.hsn_sac);
    if (uqc != null) { out.uqc = uqc; out.from.uqc = 'hsn'; }
  }
  return out;
}

// The purpose an entry's item lines post under (§8.4): sales invoices and debit notes to customers sell; credit notes take sales back;
// purchase bills buy; debit notes to vendors take purchases back. null for a receipt or a payment.
export const gaPurposeOfKind = kind => (typeof kind === 'string' && has(PURPOSES, kind) ? PURPOSES[kind] : null);

// The rule an item line posts by: of the active rules of the purpose whose supply is either or the line's, and whose rate is any or the
// line's, the most particular — a rule naming the supply outranks one naming the rate, and one naming both outranks either. null for none.
// A rule's rate is `gst_rate_e4` (ten-thousandths of a percent), or null for any.
export function gaLedgerRuleFor(rules, { purpose, supply, rate_e4: rate } = {}) {
  let best = null;
  for (const r of Array.isArray(rules) ? rules : []) {
    if (!r || r.active === false || r.purpose !== purpose) continue;
    if (r.supply != null && r.supply !== supply) continue;
    if (r.gst_rate_e4 != null && r.gst_rate_e4 !== rate) continue;
    const score = (r.supply != null ? 2 : 0) + (r.gst_rate_e4 != null ? 1 : 0);
    if (!best || score > best.score) best = { rule: r, score };
  }
  return best ? best.rule : null;
}

// The goods' rate for a charge that follows the goods (§8.4): over the form's lines as built ({ kind, tax_type, taxable_paise, gst_rate_e4 }),
// the taxable item lines. One rate: that rate. Several: the rate of the line with the largest taxable value (the first on a tie), `mixed`.
// No goods: null (the charge takes its own rule's rate).
export function gaGoodsRate(lines) {
  const goods = (Array.isArray(lines) ? lines : []).filter(l => l && l.kind === 'item' && l.tax_type === 'taxable' && Number.isFinite(l.gst_rate_e4));
  if (!goods.length) return null;
  const rates = new Set(goods.map(l => l.gst_rate_e4));
  if (rates.size === 1) return { rate_e4: goods[0].gst_rate_e4, mixed: false };
  let largest = goods[0];
  for (const l of goods) if ((l.taxable_paise ?? 0) > (largest.taxable_paise ?? 0)) largest = l;
  return { rate_e4: largest.gst_rate_e4, mixed: true };
}

// An order line's figures, in thousandths of a unit (§8.6): what is still open of it (ordered − closed short), what is pending (open − billed,
// never below nothing), what was billed over it, and what drafts bill of it (shown apart: they are not billed yet).
export function gaOrderLineFigures({ ordered_e3: ordered = 0, billed_e3: billed = 0, drafts_e3: drafts = 0, closed_e3: closed = 0 } = {}) {
  const open = Math.max(0, ordered - closed);
  return { open_e3: open, pending_e3: Math.max(0, open - billed), over_e3: Math.max(0, billed - open), drafts_e3: drafts };
}

// What an order shows as (§8.6): cancelled or closed (closed short) as its status says; else billed when nothing is pending on any line;
// else open.
export function gaOrderStatusOf(order, lines) {
  if (order?.status === 'cancelled') return 'cancelled';
  if (order?.status === 'closed') return 'closed';
  const all = Array.isArray(lines) ? lines : [];
  return all.length && all.every(l => (l?.pending_e3 ?? 0) === 0) ? 'billed' : 'open';
}

// A document's details with its dispatch updates on top, oldest (lowest id) first: a transport field takes the update's value, a bill-to
// or ship-to takes the update's fields over its own. The details row itself is not changed. null for no details.
export function gaDetailsEffective(details, updates) {
  if (details == null) return null;
  const out = { ...details };
  for (const k of ['bill_to', 'ship_to']) if (out[k] && typeof out[k] === 'object') out[k] = { ...out[k] };
  const ordered = (Array.isArray(updates) ? updates : []).slice().sort((a, b) => (a?.id ?? 0) - (b?.id ?? 0));
  for (const u of ordered) {
    for (const [k, v] of Object.entries(u?.changes ?? {})) {
      if ((k === 'bill_to' || k === 'ship_to') && v && typeof v === 'object') out[k] = { ...(out[k] ?? {}), ...v };
      else out[k] = v;
    }
  }
  return out;
}

const norm = v => (v == null ? '' : String(v).trim().replace(/\s+/g, ' ').toLowerCase());
// Whether two addresses are one place: their lines, place, PIN, state and GSTIN alike, ignoring capitals and runs of spaces.
export function gaSameAddress(a, b) {
  if (a == null || b == null) return a == null && b == null;
  return ['line1', 'line2', 'place', 'pin', 'state_code', 'gstin'].every(k => norm(a[k]) === norm(b[k]));
}
