// General Accounting — Tally's documents through GA's one bill form (design docs/superpowers/specs/2026-11-27-ga-tally-items-orders-design.md
// §8.8; plan docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Task 11, rulings R10–R13, R22–R25). PURE: a staged vouchers row and
// the plan the import makes of it as a plain voucher (ga-migration.js gaMigCheckVoucher) in, and out the bill form that entry makes — the
// form a person would have filled in, Tally's own figures kept — or the reason it can't (a fallback: the row then comes in as today).
//
//   gaMigFormKindOf(voucherType, partySide)   which bill form a Tally entry is (call 11)
//   gaMigFormOf(row, plan, ctx)               { kind, form, as_in_tally, against_ref, notes } | { fallback: { code, message } } | null
//   gaMigAccountsOf({ lines, allocation })    an entry's accounts, as the check compares them (R12)
//   gaMigSameAccounts(a, b)                   { same, differences }
//
// The form is what gaArapCleanForm reads, with two keys of the import's own on each item line (`_order_no`, Tally's order number, and
// `_item_key`, the ERP item's key) for the commit's order links (R8), which it takes off before saving. `as_in_tally` is the server-side
// option the commit hands gaArapCreateEntry (Task 12): the entry's identity, Tally's GST by head and its round-off.
//
// `ctx` is what the commit reads of the book (Task 13):
//   ledgerOf(key)        the ledger a Tally ledger name maps to, by the name as matching reads it: { id, is_party, side ('receivable' |
//                        'payable' | null), tax_role, in_duties, is_round_off, tds_tcs }, or null
//   partyChoice(name)    'ledger_lines' when the party's item lines are kept as ledger lines (Migration › Items), else null
//   itemTarget(name)     what the item map gives a Tally item: { source, id }, 'ledger_lines' or null (gaMigItemKeysOf, gaMigItemTarget)
//   unitUqc(unit)        a Tally unit's UQC, or null
//   stateCodeOf(text)    a state as Tally names it, to its GST code (ga-migration.js gaMigStateCode), or null
//   splitInputOf         the GST split (R16): output ledger id → its Input ledger id
import { createHash } from 'node:crypto';
import { gaCleanAddress, gaCleanDetails } from './ga-arap-build.js';
import { gaNormName } from './ga-import.js';
import { gaStateOfGstin } from './ga-tax-in.js';
import { gaItemKey } from '../../client/src/lib/general-accounting/trade.js';
import { gaTallyDueText } from '../../client/src/lib/general-accounting/tally-xml.js';

const GST_HEADS = ['cgst', 'sgst', 'igst'];
// The import source an entry made this way carries, as a plain Tally import's voucher does (ga-migration.js GA_SOURCES): made outside
// General Accounting (compliance.js gaMadeOutside), not one of its own workings.
const TALLY = 'tally';
const RAISING = new Set(['sales_invoice', 'purchase_bill', 'debit_note']);
const TAX_TYPES = new Map([['taxable', 'taxable'], ['exempt', 'exempt'], ['nil rated', 'nil'], ['nil', 'nil'], ['non-gst', 'non_gst'], ['non gst', 'non_gst']]);
const fallback = (code, message) => ({ fallback: { code, message } });
const note = (kind, message) => ({ kind, message });
const cut = (s, max) => (typeof s === 'string' && s.trim() ? s.trim().slice(0, max) : null);

// ── The kind ─────────────────────────────────────────────────────────────────────────────────

// Which bill form an entry of a voucher type is (call 11): a sale a sales invoice, a credit note a credit note, a purchase a purchase bill,
// a debit note a debit note to the vendor for a payable party and a customer's debit note for a receivable one; null for anything else.
export function gaMigFormKindOf(voucherType, partySide) {
  switch (voucherType) {
    case 'sales': return 'sales_invoice';
    case 'credit_note': return 'credit_note';
    case 'purchase': return 'purchase_bill';
    case 'debit_note': return partySide === 'payable' ? 'vendor_debit_note' : partySide === 'receivable' ? 'debit_note' : null;
    default: return null;
  }
}

// ── Pieces ───────────────────────────────────────────────────────────────────────────────────

// A quantity in thousandths as the form's text (10000000 → '10000', 2500 → '2.5'), or null.
const qtyText = e3 => {
  if (!Number.isSafeInteger(e3)) return null;
  const sign = e3 < 0 ? '-' : '';
  const a = Math.abs(e3);
  const part = a % 1000;
  return `${sign}${Math.floor(a / 1000)}${part ? `.${String(part).padStart(3, '0').replace(/0+$/, '')}` : ''}`;
};
// The GST rate a Tally line carries: its own rate, else its IGST, else CGST + SGST; null when it gives none.
const rateOf = gst => {
  if (!gst) return null;
  if (gst.rate != null) return gst.rate;
  if (gst.igst != null) return gst.igst;
  return gst.cgst != null && gst.sgst != null ? Math.round((gst.cgst + gst.sgst) * 10000) / 10000 : null;
};
// Tally's taxability as the form's tax type, or null when it names none GA knows.
const taxTypeOf = taxability => TAX_TYPES.get(String(taxability ?? '').trim().toLowerCase()) ?? null;
// An HSN or SAC as the form takes one (2 to 8 digits), or null.
const hsnOf = hsn => {
  const digits = typeof hsn === 'string' ? hsn.replace(/[\s.]/g, '') : '';
  return /^[0-9]{2,8}$/.test(digits) ? digits : null;
};
// A paise amount's side on the line: its debit less its credit.
const signed = l => (l.debit_paise ?? 0) - (l.credit_paise ?? 0);
// A GST head a tax role is ('cgst', 'sgst', 'igst'), or null.
const headOf = role => /^(?:output|input)_(cgst|sgst|igst)$/.exec(role ?? '')?.[1] ?? null;
const isTdsTcs = ledger => Boolean(ledger?.tds_tcs) || /^(?:tds|tcs)_/.test(ledger?.tax_role ?? '');

// A header block of Tally's (the reader's { name, lines, place, state, pin, gstin }) as the form's address: its first line line1, the lines
// between line2 (joined by ', '), its place the block's place, else its last line. What gaCleanAddress refuses leaves the block out.
function addressOf(block, ctx, what, notes) {
  if (!block) return null;
  const lines = (block.lines ?? []).filter(Boolean);
  const placeLine = block.place ?? (lines.length >= 2 ? lines[lines.length - 1] : null);
  const rest = lines.slice(1);
  if (rest.length && placeLine && gaNormName(rest[rest.length - 1]) === gaNormName(placeLine)) rest.pop();
  const state = (block.state ? ctx.stateCodeOf?.(block.state) ?? null : null) ?? (block.gstin ? gaStateOfGstin(block.gstin) : null);
  const raw = { name: cut(block.name, 200), line1: cut(lines[0], 100), line2: cut(rest.join(', '), 100), place: cut(placeLine, 50),
    pin: block.pin ?? null, state_code: state, gstin: block.gstin ?? null };
  try {
    return gaCleanAddress(raw, what);
  } catch (e) {
    notes.push(note('address_left_out', `Tally's ${what.replace('_', '-')} address is left out: ${e.message}`));
    return null;
  }
}

// The form's details from Tally's header (§8.8, R24, R25): the buyer's order, the transport (the e-way bill's block for the transporter,
// mode and distance), the LR, the terms; on a sale, Tally's own reference as other_references. A value the form refuses is left out.
function detailsOf(row, kind, notes) {
  const h = row.header ?? {};
  const ewb = (h.ewb ?? []).find(e => !e.cancelled) ?? (h.ewb ?? [])[0] ?? null;
  const want = {
    buyer_order_no: cut(h.buyer_order_no, 60), buyer_order_date: h.buyer_order_date ?? null,
    other_references: kind === 'sales_invoice' ? cut(row.reference, 200) : null,
    dispatched_through: cut(h.shipped_by, 100), transporter_id: cut(ewb?.transporter_id, 15),
    vehicle_no: (ewb?.vehicle_no ?? h.vehicle_no) ? String(ewb?.vehicle_no ?? h.vehicle_no).replace(/[\s-]/g, '').toUpperCase() : null,
    transport_mode: ewb?.mode ?? null, distance_km: Number.isInteger(ewb?.distance_km) ? ewb.distance_km : null,
    destination: cut(h.destination, 100), lr_no: cut(h.lr_no, 30), lr_date: h.lr_date ?? null, delivery_terms: cut(h.delivery_terms, 200),
  };
  const kept = {};
  for (const [k, v] of Object.entries(want)) {
    if (v == null) continue;
    try {
      gaCleanDetails({ [k]: v });
      kept[k] = v;
    } catch (e) {
      notes.push(note('detail_left_out', `Tally's ${k.replace(/_/g, ' ')} is left out: ${e.message}`));
    }
  }
  return gaCleanDetails(kept);
}

// ── The form ─────────────────────────────────────────────────────────────────────────────────

// The bill form a staged row makes (see the header). null for an entry of a type no bill form makes (a receipt, a journal). A fallback
// (R13), pure ones only here — the commit adds the rest: BILLS_DONT_FIT (the party's bills aren't the form's one bill: an Agst Ref on a
// sale or a purchase, two New Refs, a bill short of the line, a note against two bills), CASH_PARTY (the party line isn't a party's ledger),
// NO_SUPPLIER_BILL_NO (a purchase with no bill name and no REFERENCE), TDS_TCS_LINE (a TDS or TCS line), ITEM_NO_LEDGER (an item line
// with no accounting allocation), SPLIT_HEAD_MANY (one GST head on more than one ledger: the form posts each head to one), FORM_REFUSED (a
// line on the party's side, which the form has no line for).
export function gaMigFormOf(row, plan, ctx) {
  const type = plan?.voucher_type;
  if (!['sales', 'credit_note', 'purchase', 'debit_note'].includes(type)) return null;
  const party = plan.party_key ? ctx.ledgerOf(plan.party_key) : null;
  if (!party?.is_party) {
    return fallback('CASH_PARTY', `${row.party_name || 'Its party'} isn't a party's ledger (a cash sale, say): the bill form is a party's, so it comes in as a voucher.`);
  }
  const kind = gaMigFormKindOf(type, party.side);
  if (!kind) return fallback('CASH_PARTY', `${row.party_name || 'Its party'} is neither a customer's nor a vendor's ledger, so it comes in as a voucher.`);
  const rowLines = row.lines ?? [];
  const inventory = row.inventory ?? [];
  const keyOf = l => gaNormName(l.ledger_name);
  const ledgerOfLine = l => ctx.ledgerOf(keyOf(l));

  // Lines the form can't carry.
  const tdsAt = rowLines.findIndex(l => isTdsTcs(ledgerOfLine(l)));
  if (tdsAt >= 0) return fallback('TDS_TCS_LINE', `Line ${tdsAt + 1} (${rowLines[tdsAt].ledger_name}) is a TDS or TCS line, which the bill form can't carry as Tally made it.`);
  const noLedger = inventory.findIndex(e => !Number.isInteger(e.amount_line) || !rowLines[e.amount_line]);
  if (noLedger >= 0) {
    return fallback('ITEM_NO_LEDGER', `Item line ${noLedger + 1} (${inventory[noLedger].item_name || 'no stock item'}) has no accounting allocation: there's no ledger to post it to.`);
  }
  const headLedgers = new Map();
  for (const l of plan.lines ?? []) {
    const head = headOf(ctx.ledgerOf(l.key)?.tax_role);
    if (head) headLedgers.set(head, new Set([...(headLedgers.get(head) ?? []), l.ledger_id]));
  }
  const many = [...headLedgers].find(([, ids]) => ids.size > 1);
  if (many) return fallback('SPLIT_HEAD_MANY', `Its ${many[0].toUpperCase()} is on ${many[1].size} ledgers; the bill form posts each head to one.`);

  // The party's bills: the form's one bill.
  const partyAt = rowLines.map((l, i) => (keyOf(l) === plan.party_key ? i : -1)).filter(i => i >= 0);
  const partyLine = rowLines[partyAt[0]];
  const bills = (partyLine?.bills ?? []).filter(b => b.name && b.amount_paise > 0 && b.type !== 'on_account');
  const amount = partyLine ? Math.abs(signed(partyLine)) : 0;
  const purchaseBill = kind === 'purchase_bill';
  const newRef = bills.length === 1 && bills[0].type === 'new_ref' ? bills[0] : null;
  const agstRef = bills.length === 1 && bills[0].type === 'agst_ref' ? bills[0] : null;
  if (purchaseBill && !newRef && !bills.length && !cut(row.reference, 100)) {
    return fallback('NO_SUPPLIER_BILL_NO', "It names no supplier's bill: no New Ref and no reference. The bill form's purchase bill needs the supplier's number.");
  }
  const fits = partyAt.length === 1 && (RAISING.has(kind) ? newRef && newRef.amount_paise === amount : !bills.length || (agstRef && agstRef.amount_paise === amount));
  if (!fits) {
    return fallback('BILLS_DONT_FIT', `Its party's bills (${(partyLine?.bills ?? []).map(b => `${b.type ?? 'unknown'} ${b.name || '—'}`).join(', ') || 'none'}) aren't the one `
      + `${RAISING.has(kind) ? 'New Ref' : 'bill it is against'} the bill form makes, so it comes in as a voucher.`);
  }
  const partyDebit = signed(partyLine) > 0;

  // The lines.
  const notes = [];
  const allocations = new Set(inventory.map(e => e.amount_line));
  const choice = ctx.partyChoice?.(row.party_name) ?? null;
  const lines = [];
  for (const [i, e] of inventory.entries()) {
    const alloc = rowLines[e.amount_line];
    if ((signed(alloc) > 0) === partyDebit) {
      return fallback('FORM_REFUSED', `Item line ${i + 1} (${e.item_name || 'no stock item'}) is on the party's side, which the bill form has no line for.`);
    }
    const ledger = ledgerOfLine(alloc);
    const target = choice === 'ledger_lines' ? 'ledger_lines' : (e.item_name ? ctx.itemTarget?.(e.item_name) ?? null : null);
    const item = target && target !== 'ledger_lines' ? { source: target.source, id: target.id } : null;
    const hsn = hsnOf(e.hsn);
    if (e.hsn && !hsn) notes.push(note('hsn_left_out', `Item line ${i + 1} (${e.item_name}): Tally's HSN ${e.hsn} isn't 2 to 8 digits, so it's left blank.`));
    lines.push({
      item, ledger_id: ledger?.id ?? null, description: cut((e.descriptions ?? []).join('\n'), 500), hsn_sac: hsn, qty: qtyText(e.qty_e3),
      unit: e.unit ?? null, uqc: e.unit ? ctx.unitUqc?.(e.unit) ?? null : null, rate: e.rate ?? null, amount_paise: Math.abs(signed(alloc)),
      tax_type: taxTypeOf(e.taxability) ?? 'taxable', gst_rate: rateOf(e.gst), packages: e.packages ?? null, erp_missing: !target,
      _order_no: kind === 'sales_invoice' ? e.order?.no ?? null : null, _item_key: item ? gaItemKey(item.source, item.id) : null,
    });
  }
  let roundOffLedger = null;
  let roundOff = 0;
  for (const [i, l] of rowLines.entries()) {
    if (partyAt.includes(i) || allocations.has(i)) continue;
    const ledger = ledgerOfLine(l);
    if (headOf(ledger?.tax_role)) continue;
    if (ledger?.is_round_off) {
      roundOffLedger ??= ledger.id;
      // The build's sign: what rounding adds to the party's amount (rounded less worked out). Tally's line on the items' side adds.
      roundOff += partyDebit ? -signed(l) : signed(l);
      continue;
    }
    if ((signed(l) > 0) === partyDebit) {
      return fallback('FORM_REFUSED', `Line ${i + 1} (${l.ledger_name}) is on the party's side, which the bill form has no line for.`);
    }
    const rate = rateOf(l.gst);
    lines.push({
      item: null, ledger_id: ledger?.id ?? null, description: null, hsn_sac: hsnOf(l.gst?.hsn_sac), qty: null, unit: null, uqc: null, rate: null,
      amount_paise: Math.abs(signed(l)), tax_type: taxTypeOf(l.gst?.taxability) ?? (rate != null ? 'taxable' : 'non_gst'), gst_rate: rate,
      packages: null, erp_missing: false, _order_no: null, _item_key: null,
    });
  }

  // The header.
  const purchaseSide = kind === 'purchase_bill' || kind === 'vendor_debit_note';
  const form = {
    party_ledger_id: party.id, date: plan.voucher_date, narration: plan.narration ?? null, reference: plan.reference ?? null, lines,
    round_off: roundOffLedger != null, round_off_ledger_id: roundOffLedger,
  };
  if (RAISING.has(kind)) {
    form.bill_ref = newRef.name.slice(0, 100);
    if (purchaseBill && row.reference && gaNormName(row.reference) !== gaNormName(newRef.name)) {
      notes.push(note('bill_name_differs', `Tally's bill is named ${newRef.name}, not the supplier's number ${row.reference}: the bill keeps Tally's name, and the voucher the supplier's number as its reference.`));
    }
    form.bill_date = purchaseBill ? row.reference_date ?? null : null;
    const said = row.header?.payment_due ?? null;
    const due = said ? gaTallyDueText(said, row.date) : null;
    if (said && !due) notes.push(note('due_unread', `Tally's due date of payment "${said}" can't be read: the bill's own due date is used.`));
    form.due_date = due ?? newRef.due_date ?? null;
  }
  if (purchaseSide) form.supplier_address = addressOf(row.header?.bill_to, ctx, 'supplier_address', notes);
  else {
    form.bill_to = addressOf(row.header?.bill_to, ctx, 'bill_to', notes);
    form.ship_to = addressOf(row.header?.ship_to, ctx, 'ship_to', notes);
    if (kind === 'sales_invoice' || kind === 'debit_note') form.dispatch_from = addressOf(row.header?.dispatch_from, ctx, 'dispatch_from', notes);
  }
  form.details = detailsOf(row, kind, notes);

  // As in Tally: the identity a plain import gives the voucher, Tally's GST by head (after the split), and its round-off.
  const taxes = { cgst_paise: 0, sgst_paise: 0, igst_paise: 0 };
  for (const head of GST_HEADS) {
    const sum = (plan.lines ?? []).filter(l => headOf(ctx.ledgerOf(l.key)?.tax_role) === head).reduce((s, l) => s + signed(l), 0);
    taxes[`${head}_paise`] = Math.abs(sum);
  }
  const as_in_tally = {
    identity: {
      source_type: TALLY, source_key: row.source_key, source_fingerprint: createHash('sha256').update(JSON.stringify(row.lines)).digest('hex').slice(0, 64),
      issued_number: plan.issued_number ?? null, reference: plan.reference ?? null,
    },
    taxes,
    round_off_paise: roundOff,
  };
  return { kind, form, as_in_tally, against_ref: agstRef ? agstRef.name.slice(0, 100) : null, notes };
}

// ── The check (R12) ──────────────────────────────────────────────────────────────────────────

// An entry's accounts as the check compares them: { byLedger: { ledger id: { debit_paise, credit_paise } }, newRefs: { name: paise },
// agstRefs: { name: paise } }. `lines` are { ledger_id, debit_paise, credit_paise, bill_ref }; `allocation` [{ ref, amount_paise }], the
// bills it settles. A line's bill is a New Ref unless the entry settles a bill of that name; a New Ref's paise are signed (debit less
// credit). GST rows are no part of it.
export function gaMigAccountsOf({ lines = [], allocation = [] } = {}) {
  const byLedger = {};
  const newRefs = {};
  const agstRefs = {};
  const settled = new Set((allocation ?? []).map(a => a.ref));
  for (const l of lines ?? []) {
    const k = String(l.ledger_id);
    const e = byLedger[k] ?? { debit_paise: 0, credit_paise: 0 };
    e.debit_paise += l.debit_paise ?? 0;
    e.credit_paise += l.credit_paise ?? 0;
    byLedger[k] = e;
    if (l.bill_ref && !settled.has(l.bill_ref)) newRefs[l.bill_ref] = (newRefs[l.bill_ref] ?? 0) + signed(l);
  }
  for (const a of allocation ?? []) agstRefs[a.ref] = (agstRefs[a.ref] ?? 0) + (a.amount_paise ?? 0);
  return { byLedger, newRefs, agstRefs };
}

const sameMap = (x, y) => {
  const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
  return [...keys].every(k => x[k] === y[k]);
};
const shown = m => Object.entries(m).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';

// Whether two entries' accounts are the same (R12): { same, differences }, one difference per ledger whose debits or credits differ (in
// ledger order), one when the New Ref bills differ, one when the settled bills do. Each says what each side has.
export function gaMigSameAccounts(a, b) {
  const differences = [];
  const ledgers = [...new Set([...Object.keys(a.byLedger), ...Object.keys(b.byLedger)])].sort((x, y) => Number(x) - Number(y));
  for (const id of ledgers) {
    const x = a.byLedger[id] ?? { debit_paise: 0, credit_paise: 0 };
    const y = b.byLedger[id] ?? { debit_paise: 0, credit_paise: 0 };
    if (x.debit_paise !== y.debit_paise || x.credit_paise !== y.credit_paise) {
      differences.push({ kind: 'ledger', ledger_id: Number(id), a: x, b: y,
        message: `Ledger ${id}: Dr ${x.debit_paise} / Cr ${x.credit_paise} against Dr ${y.debit_paise} / Cr ${y.credit_paise} paise.` });
    }
  }
  if (!sameMap(a.newRefs, b.newRefs)) {
    differences.push({ kind: 'new_refs', a: a.newRefs, b: b.newRefs, message: `The bills it raises: ${shown(a.newRefs)} against ${shown(b.newRefs)}.` });
  }
  if (!sameMap(a.agstRefs, b.agstRefs)) {
    differences.push({ kind: 'agst_refs', a: a.agstRefs, b: b.agstRefs, message: `The bills it settles: ${shown(a.agstRefs)} against ${shown(b.agstRefs)}.` });
  }
  return { same: differences.length === 0, differences };
}
