// General Accounting — its own invoicing: the book's trade masters (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md
// §8.3, §8.4, §8.5, §8.18; plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Tasks 3–5). The work behind routes/ga-trade.js:
//
//   item settings   the HSN/SAC, unit as printed and UQC of a kind of ERP item (ga_item_defaults) and of one item (ga_item_overrides)
//   posting rules   the ledger an item line posts to, by purpose × supply × GST rate (ga_item_ledger_rules), and the "GST follows the
//                   goods" mark on a charge ledger (ga_ledgers.gst_follows_goods)
//   addresses       a party ledger's addresses (ga_party_addresses), each with its own GSTIN and state, one the billing default and one
//                   the shipping default
//   items           the ERP's products, materials and tools as a picker offers them, each with the HSN/SAC, unit and UQC it fills
//
// General Accounting reads the ERP's masters (products, materials, tools, customers, vendors) and writes none of them: an item here is named
// by its source and its bare id. No tariff code or GST rate is assumed in code: these are the book's settings, entered once. Reads take the
// pool's `q` (rd) and write nothing; writes take the route's transaction (qc for rows, oc for one row) and append their audit row in it.
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaIdOf, gaOptionalText } from './ga-masters.js';
import { gaRateE4, gaRateText } from './ga-tax.js';
import { gaGroupKinds } from './ga-vouchers.js';
import { gaArapPartySides } from './ga-post-hooks.js';
import { gaCleanAddress, gaItemLedgerProblem } from './ga-arap-build.js';
import { gaMigStateCode } from './ga-migration.js';
import { GA_IN_STATES, gaIsGstin, gaStateOfGstin, gaTaxId } from './ga-tax-in.js';
import { GA_ITEM_SOURCES, GA_TRADE_PURPOSES, gaItemKey, gaItemTaxFill } from '../../client/src/lib/general-accounting/trade.js';

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
// The ERP's own lists (its CHECKs on materials.category and tools.family): what a default can be set for even before an item of it exists.
// 'trading' is the ERP's trading items' category (20261005150000_trading_items.sql; design 2026-11-27 §8.8).
export const GA_ERP_MATERIAL_CATEGORIES = Object.freeze(['board', 'ink', 'foil', 'adhesive', 'laminate', 'other', 'trading']);
export const GA_ERP_TOOL_FAMILIES = Object.freeze(['die', 'plate', 'block', 'shade_card']);
const SUPPLIES = Object.freeze(['intra', 'inter']);
const SOURCE_TABLE = Object.freeze({ product: 'products', material: 'materials', tool: 'tools' });

// Who acts: { id, name }.
function gaWho(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!Number.isSafeInteger(actor?.id) || !name) throw new Error('A trade master write needs to know who is acting: pass { id, name, roles }');
  return { id: actor.id, name };
}
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
function gaTradeBody(input) {
  if (!isObject(input)) throw gaBad('Send the details as a JSON object.');
  return input;
}
function gaBookOfBody(body) {
  const id = gaIdOf(body.book_id);
  if (id == null) throw gaBad('Say which book this is for.', 'book_id');
  return id;
}

// ── Cleaning: one spelling, a 400 for a value of the wrong kind ───────────────────────────────

export function gaCleanSource(value, field = 'item_source') {
  if (typeof value === 'string' && GA_ITEM_SOURCES.includes(value)) return value;
  throw gaBad('An item is a product, a material or a tool.', field);
}
export function gaCleanHsn(value, field = 'hsn_sac') {
  if (value == null || value === '') return null;
  const digits = typeof value === 'string' || typeof value === 'number' ? String(value).replace(/[\s.]/g, '') : '';
  if (!/^[0-9]{2,8}$/.test(digits)) throw gaBad('An HSN or SAC code is 2 to 8 digits, like 4819 or 48192090.', field);
  return digits;
}
export function gaCleanUqc(value, field = 'uqc') {
  if (value == null || value === '') return null;
  const text = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(text)) throw gaBad('A UQC is the GST unit code of three letters, like NOS or KGS.', field);
  return text;
}
export const gaCleanUnit = (value, field = 'unit') => gaOptionalText(value === '' ? null : value, field, 20);
function cleanKind(value, field = 'item_kind') {
  if (value == null) return '';
  if (typeof value !== 'string') throw gaBad('The kind is the ERP\'s product type, material category or tool family.', field);
  const text = value.trim();
  if (text.length > 40) throw gaBad('That is too long: 40 characters at most.', field);
  return text;
}
const rateOf = (value, field = 'gst_rate') => (value == null || value === '' ? null : gaRateE4(value, field));
const rateE4OfRow = rate => (rate == null ? null : gaRateE4(String(rate)));

// ── Reading ───────────────────────────────────────────────────────────────────────────────────

const DEFAULT_COLS = 'id, book_id, item_source, item_kind, hsn_sac, unit, uqc, created_by, created_at, updated_by, updated_at';
const RULE_COLS = 'r.id, r.book_id, r.purpose, r.supply, r.gst_rate, r.ledger_id, l.name AS ledger_name, r.active, r.notes, r.created_by, r.created_at, r.updated_by, r.updated_at';
const ruleOut = r => (r ? { ...r, gst_rate: r.gst_rate == null ? null : Number(r.gst_rate), gst_rate_e4: rateE4OfRow(r.gst_rate) } : null);

// An ERP item's code and name by its source and id, for an override's row: products and materials by code and name, a tool by its title.
const ITEM_NAME_SQL = (alias, sourceCol, idCol) => `
  LEFT JOIN products ${alias}p ON ${sourceCol} = 'product' AND ${alias}p.id = ${idCol}
  LEFT JOIN materials ${alias}m ON ${sourceCol} = 'material' AND ${alias}m.id = ${idCol}
  LEFT JOIN tools ${alias}t ON ${sourceCol} = 'tool' AND ${alias}t.id = ${idCol}`;

// The book's item settings and posting rules (GET /general-accounting/trade/settings): the kind defaults, the per-item overrides (with the
// ERP item's code and name), the rules (each with its ledger's name, its rate in ten-thousandths), the ledgers marked "GST follows the
// goods", and the kinds a default can be set for — the ERP's product types (and '' for a product with none), its material categories and
// its tool families.
export async function gaTradeSettings(rd, bookId) {
  const defaults = await rd(`SELECT ${DEFAULT_COLS} FROM ga_item_defaults WHERE book_id = $1 ORDER BY item_source, item_kind`, [bookId]);
  const overrides = await rd(
    `SELECT o.id, o.book_id, o.item_source, o.item_id, o.hsn_sac, o.unit, o.uqc, o.updated_by, o.updated_at,
            COALESCE(op.code, om.code, ot.code) AS item_code, COALESCE(op.name, om.name, ot.title) AS item_name
       FROM ga_item_overrides o ${ITEM_NAME_SQL('o', 'o.item_source', 'o.item_id')}
      WHERE o.book_id = $1 ORDER BY o.item_source, lower(COALESCE(op.name, om.name, ot.title, '')), o.item_id`, [bookId]);
  const rules = await rd(
    `SELECT ${RULE_COLS} FROM ga_item_ledger_rules r JOIN ga_ledgers l ON l.id = r.ledger_id
      WHERE r.book_id = $1 ORDER BY r.purpose, r.supply NULLS LAST, r.gst_rate NULLS LAST, r.id`, [bookId]);
  const follows = await rd('SELECT id FROM ga_ledgers WHERE book_id = $1 AND gst_follows_goods ORDER BY id', [bookId]);
  const types = await rd(`SELECT DISTINCT COALESCE(btrim(product_type), '') AS k FROM products ORDER BY 1`);
  const product = [...new Set(['', ...types.map(t => t.k)])].sort();
  return {
    defaults, overrides, rules: rules.map(ruleOut), follows_goods: follows.map(r => r.id),
    kinds: { product, material: [...GA_ERP_MATERIAL_CATEGORIES], tool: [...GA_ERP_TOOL_FAMILIES] },
  };
}

// A ledger of the book with what a posting rule or the follows-goods mark asks of it, or null when it is not this book's:
// { id, name, active, manual_entry, side (null: no party), is_bank_cash, gst_follows_goods }.
async function gaTradeLedgerOf(rd, bookId, ledgerId) {
  const l = (await rd(`SELECT id, book_id, name, group_id, active, manual_entry, gst_follows_goods FROM ga_ledgers WHERE id = $1`, [ledgerId]))[0];
  if (!l || l.book_id !== bookId) return null;
  const kinds = await gaGroupKinds(rd, bookId);
  const sides = await gaArapPartySides(rd, bookId, [l.id]);
  return { id: l.id, name: l.name, active: l.active, manual_entry: l.manual_entry, side: sides.get(l.id) ?? null,
    is_bank_cash: kinds.get(l.group_id)?.is_bank_cash === true, gst_follows_goods: l.gst_follows_goods };
}

// Whether the ERP holds an item: its row in products, materials or tools.
export async function gaErpItemExists(rd, source, id) {
  const table = SOURCE_TABLE[source];
  return Boolean(table && id != null && (await rd(`SELECT 1 AS one FROM ${table} WHERE id = $1`, [id]))[0]);
}

// ── Writing ───────────────────────────────────────────────────────────────────────────────────

// Set the HSN/SAC, unit and UQC of a kind of item (PUT /general-accounting/trade/item-defaults): { book_id, item_source, item_kind,
// hsn_sac, unit, uqc }. All three blank removes the kind's default. Answers { item_default } (null once removed).
export async function gaSaveItemDefault(qc, oc, input, actor) {
  const by = gaWho(actor);
  const body = gaTradeBody(input);
  const bookId = gaBookOfBody(body);
  const source = gaCleanSource(body.item_source);
  const kind = cleanKind(body.item_kind);
  const values = { hsn_sac: gaCleanHsn(body.hsn_sac), unit: gaCleanUnit(body.unit), uqc: gaCleanUqc(body.uqc) };
  const before = await oc(`SELECT ${DEFAULT_COLS} FROM ga_item_defaults WHERE book_id = $1 AND item_source = $2 AND item_kind = $3 FOR UPDATE`,
    [bookId, source, kind]);
  if (values.hsn_sac == null && values.unit == null && values.uqc == null) {
    if (!before) return { item_default: null };
    await qc('DELETE FROM ga_item_defaults WHERE id = $1', [before.id]);
    await gaAudit(qc, { bookId, entity: 'item_default', entityId: before.id, action: 'remove', userId: by.id, userName: by.name, before });
    return { item_default: null };
  }
  const row = await oc(
    `INSERT INTO ga_item_defaults (book_id, item_source, item_kind, hsn_sac, unit, uqc, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (book_id, item_source, item_kind) DO UPDATE SET hsn_sac = EXCLUDED.hsn_sac, unit = EXCLUDED.unit, uqc = EXCLUDED.uqc,
       updated_by_id = $7, updated_by = $8, updated_at = now()
     RETURNING ${DEFAULT_COLS}`, [bookId, source, kind, values.hsn_sac, values.unit, values.uqc, by.id, by.name]);
  await gaAudit(qc, { bookId, entity: 'item_default', entityId: row.id, action: 'save', userId: by.id, userName: by.name, before, after: row });
  return { item_default: row };
}

// Set one ERP item's own HSN/SAC, unit and UQC (PUT /general-accounting/trade/item-overrides): { book_id, item_source, item_id, … }. The
// item must be one the ERP holds. All three blank removes the override. Answers { item_override } (null once removed).
export async function gaSaveItemOverride(qc, oc, input, actor) {
  const by = gaWho(actor);
  const body = gaTradeBody(input);
  const bookId = gaBookOfBody(body);
  const source = gaCleanSource(body.item_source);
  const itemId = gaIdOf(body.item_id);
  if (itemId == null || !(await gaErpItemExists(qc, source, itemId))) throw gaBad("That item isn't one of the ERP's.", 'item_id');
  const values = { hsn_sac: gaCleanHsn(body.hsn_sac), unit: gaCleanUnit(body.unit), uqc: gaCleanUqc(body.uqc) };
  const cols = 'id, book_id, item_source, item_id, hsn_sac, unit, uqc, created_by, created_at, updated_by, updated_at';
  const before = await oc(`SELECT ${cols} FROM ga_item_overrides WHERE book_id = $1 AND item_source = $2 AND item_id = $3 FOR UPDATE`,
    [bookId, source, itemId]);
  if (values.hsn_sac == null && values.unit == null && values.uqc == null) {
    if (!before) return { item_override: null };
    await qc('DELETE FROM ga_item_overrides WHERE id = $1', [before.id]);
    await gaAudit(qc, { bookId, entity: 'item_override', entityId: before.id, action: 'remove', userId: by.id, userName: by.name, before });
    return { item_override: null };
  }
  const row = await oc(
    `INSERT INTO ga_item_overrides (book_id, item_source, item_id, hsn_sac, unit, uqc, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (book_id, item_source, item_id) DO UPDATE SET hsn_sac = EXCLUDED.hsn_sac, unit = EXCLUDED.unit, uqc = EXCLUDED.uqc,
       updated_by_id = $7, updated_by = $8, updated_at = now()
     RETURNING ${cols}`, [bookId, source, itemId, values.hsn_sac, values.unit, values.uqc, by.id, by.name]);
  await gaAudit(qc, { bookId, entity: 'item_override', entityId: row.id, action: 'save', userId: by.id, userName: by.name, before, after: row });
  return { item_override: row };
}

// A rule's fields, cleaned: the purpose, the supply (null: either), the rate (null: any) and the ledger, which must take an item's line.
async function gaCleanRule(rd, bookId, raw, was = null) {
  const pick = key => (Object.prototype.hasOwnProperty.call(raw, key) ? raw[key] : was?.[key]);
  const purpose = pick('purpose');
  if (typeof purpose !== 'string' || !GA_TRADE_PURPOSES.includes(purpose)) {
    throw gaBad(`A rule's purpose is one of ${GA_TRADE_PURPOSES.join(', ')}.`, 'purpose');
  }
  const supplyRaw = pick('supply');
  const supply = supplyRaw == null || supplyRaw === '' || supplyRaw === 'either' ? null : supplyRaw;
  if (supply != null && !SUPPLIES.includes(supply)) throw gaBad('The supply is within the state (intra), interstate (inter), or either.', 'supply');
  const rateE4 = Object.prototype.hasOwnProperty.call(raw, 'gst_rate') ? rateOf(raw.gst_rate) : (was ? rateE4OfRow(was.gst_rate) : null);
  const ledgerId = gaIdOf(pick('ledger_id'));
  if (ledgerId == null) throw gaBad('Choose the ledger the lines post to.', 'ledger_id');
  const ledger = await gaTradeLedgerOf(rd, bookId, ledgerId);
  const why = gaItemLedgerProblem(ledger, 'The rule');
  if (why) throw gaBad(why, 'ledger_id');
  const activeRaw = pick('active');
  if (activeRaw != null && typeof activeRaw !== 'boolean') throw gaBad('active is true or false.', 'active');
  const notes = Object.prototype.hasOwnProperty.call(raw, 'notes') ? gaOptionalText(raw.notes, 'notes', 500) : (was?.notes ?? null);
  return { purpose, supply, rate_e4: rateE4, ledger_id: ledgerId, active: activeRaw ?? true, notes };
}
// The active rule of the same purpose, supply and rate, other than `exceptId`: the one a second such rule would stand beside.
async function gaRuleAlike(rd, bookId, rule, exceptId = null) {
  return (await rd(
    `SELECT id FROM ga_item_ledger_rules WHERE book_id = $1 AND purpose = $2 AND COALESCE(supply, '') = COALESCE($3::text, '')
        AND COALESCE(gst_rate, -1) = COALESCE($4::numeric, -1) AND active AND id <> COALESCE($5::int, 0)`,
    [bookId, rule.purpose, rule.supply, rule.rate_e4 == null ? null : gaRateText(rule.rate_e4), exceptId]))[0] ?? null;
}
const alikeRefusal = () => gaError(409, 'GA_EXISTS', 'A rule for that purpose, supply and rate is in force already: change that one instead.', { field: 'purpose' });

// Add an item posting rule (POST /general-accounting/trade/ledger-rules): { book_id, purpose, supply, gst_rate, ledger_id, notes }.
export async function gaCreateLedgerRule(qc, oc, input, actor) {
  const by = gaWho(actor);
  const body = gaTradeBody(input);
  const bookId = gaBookOfBody(body);
  const rule = await gaCleanRule(qc, bookId, body);
  if (rule.active && await gaRuleAlike(qc, bookId, rule)) throw alikeRefusal();
  const made = await oc(
    `INSERT INTO ga_item_ledger_rules (book_id, purpose, supply, gst_rate, ledger_id, active, notes, created_by_id, created_by)
     VALUES ($1, $2, $3, $4::numeric, $5, $6, $7, $8, $9) RETURNING id`,
    [bookId, rule.purpose, rule.supply, rule.rate_e4 == null ? null : gaRateText(rule.rate_e4), rule.ledger_id, rule.active, rule.notes, by.id, by.name]);
  const row = ruleOut(await oc(`SELECT ${RULE_COLS} FROM ga_item_ledger_rules r JOIN ga_ledgers l ON l.id = r.ledger_id WHERE r.id = $1`, [made.id]));
  await gaAudit(qc, { bookId, entity: 'item_ledger_rule', entityId: row.id, action: 'create', userId: by.id, userName: by.name, after: row });
  return { rule: row };
}

// Change or switch off a rule (PUT /general-accounting/trade/ledger-rules/:id): any of its fields; what is not sent stays.
export async function gaUpdateLedgerRule(qc, oc, id, input, actor) {
  const by = gaWho(actor);
  const ruleId = gaIdOf(id);
  if (ruleId == null) throw gaError(404, 'GA_NOT_FOUND');
  const body = gaTradeBody(input);
  const was = ruleOut(await oc(`SELECT ${RULE_COLS} FROM ga_item_ledger_rules r JOIN ga_ledgers l ON l.id = r.ledger_id WHERE r.id = $1 FOR UPDATE OF r`, [ruleId]));
  if (!was) throw gaError(404, 'GA_NOT_FOUND');
  const rule = await gaCleanRule(qc, was.book_id, body, was);
  if (rule.active && await gaRuleAlike(qc, was.book_id, rule, ruleId)) throw alikeRefusal();
  await qc(
    `UPDATE ga_item_ledger_rules SET purpose = $2, supply = $3, gst_rate = $4::numeric, ledger_id = $5, active = $6, notes = $7,
            updated_by_id = $8, updated_by = $9, updated_at = now() WHERE id = $1`,
    [ruleId, rule.purpose, rule.supply, rule.rate_e4 == null ? null : gaRateText(rule.rate_e4), rule.ledger_id, rule.active, rule.notes, by.id, by.name]);
  const row = ruleOut(await oc(`SELECT ${RULE_COLS} FROM ga_item_ledger_rules r JOIN ga_ledgers l ON l.id = r.ledger_id WHERE r.id = $1`, [ruleId]));
  await gaAudit(qc, { bookId: was.book_id, entity: 'item_ledger_rule', entityId: ruleId, action: 'edit', userId: by.id, userName: by.name, before: was, after: row });
  return { rule: row };
}

// Mark a charge ledger "GST follows the goods", or unmark it (PUT /general-accounting/trade/follows-goods): { book_id, ledger_id, on }. A
// line on such a ledger takes the goods' rate (§8.4). A party's ledger, or a bank's or cash, is no charge. Answers { ledger }.
export async function gaSetFollowsGoods(qc, oc, input, actor) {
  const by = gaWho(actor);
  const body = gaTradeBody(input);
  const bookId = gaBookOfBody(body);
  if (typeof body.on !== 'boolean') throw gaBad('on is true or false.', 'on');
  const ledgerId = gaIdOf(body.ledger_id);
  const ledger = ledgerId == null ? null : await gaTradeLedgerOf(qc, bookId, ledgerId);
  if (!ledger) throw gaBad("That ledger isn't one of this book's.", 'ledger_id');
  if (ledger.side) throw gaBad(`${ledger.name} is a party's ledger: the mark is for a charge, such as freight outward or packing.`, 'ledger_id');
  if (ledger.is_bank_cash) throw gaBad(`${ledger.name} is a bank or cash ledger: the mark is for a charge.`, 'ledger_id');
  await oc('SELECT id FROM ga_ledgers WHERE id = $1 FOR UPDATE', [ledgerId]);
  await qc('UPDATE ga_ledgers SET gst_follows_goods = $2, updated_at = now() WHERE id = $1', [ledgerId, body.on]);
  await gaAudit(qc, {
    bookId, entity: 'ledger', entityId: ledgerId, action: 'follows_goods', userId: by.id, userName: by.name,
    before: { gst_follows_goods: ledger.gst_follows_goods }, after: { gst_follows_goods: body.on },
  });
  return { ledger: { id: ledgerId, name: ledger.name, gst_follows_goods: body.on } };
}

// ── Party addresses (§8.5) ────────────────────────────────────────────────────────────────────

const ADDRESS_COLS = `id, book_id, ledger_id, label, print_name, line1, line2, place, pin, state_code, gstin, phone, email, default_billing,
  default_shipping, active, source, created_by, created_at, updated_by, updated_at`;

// A party ledger of the book, with what an address takes from it, or null: { id, name, side, gstin, state_code, party_type, party_id }.
async function gaPartyLedgerOf(rd, bookId, ledgerId) {
  const l = ledgerId == null ? null
    : (await rd('SELECT id, book_id, name, gstin, state_code, party_type, party_id FROM ga_ledgers WHERE id = $1', [ledgerId]))[0];
  if (!l || l.book_id !== bookId) return null;
  const side = (await gaArapPartySides(rd, bookId, [l.id])).get(l.id) ?? null;
  return side ? { ...l, side } : null;
}

// An address's fields as they are kept: the address itself through gaCleanAddress (the party's printed name is its `print_name`), a
// label, a phone and an e-mail, and the marks. `was` is the row an edit starts from: what is not sent stays.
function gaCleanPartyAddress(raw, was = null) {
  const pick = key => (Object.prototype.hasOwnProperty.call(raw, key) ? raw[key] : was?.[key]);
  const a = gaCleanAddress({
    name: pick('print_name'), line1: pick('line1'), line2: pick('line2'), place: pick('place'), pin: pick('pin'),
    state_code: pick('state_code'), gstin: pick('gstin'),
  });
  const label = gaOptionalText(pick('label'), 'label', 60);
  if (!label) throw gaBad('Give the address a label, such as Head office or Plant 2.', 'label');
  const email = gaOptionalText(pick('email'), 'email', 200);
  if (email != null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw gaBad("That isn't an e-mail address.", 'email');
  const flag = key => {
    const v = pick(key);
    if (v == null) return key === 'active';
    if (typeof v !== 'boolean') throw gaBad(`${key} is true or false.`, key);
    return v;
  };
  return {
    label, print_name: a.name, line1: a.line1, line2: a.line2, place: a.place, pin: a.pin, state_code: a.state_code, gstin: a.gstin,
    phone: gaOptionalText(pick('phone'), 'phone', 20), email,
    default_billing: flag('default_billing'), default_shipping: flag('default_shipping'), active: flag('active'),
  };
}
// The GSTIN and the state agree, or the address is refused (the books would be wrong): a blank state takes the GSTIN's.
function gaSettleAddressState(a) {
  const fromGstin = a.gstin ? gaStateOfGstin(a.gstin) : null;
  if (a.state_code == null && fromGstin) return { ...a, state_code: fromGstin };
  if (a.gstin && fromGstin && a.state_code !== fromGstin) {
    throw gaBad(`That GSTIN is registered in state ${fromGstin}, not ${a.state_code}: give the address the state its GSTIN is in.`, 'gstin');
  }
  return a;
}
// Clears a default mark the address takes from the ledger's other addresses, each change audited on the address it leaves.
async function gaTakeDefaults(qc, oc, { bookId, ledgerId, exceptId = null, billing, shipping, by }) {
  await qc('SELECT id FROM ga_party_addresses WHERE ledger_id = $1 ORDER BY id FOR UPDATE', [ledgerId]);
  for (const [mark, on] of [['default_billing', billing], ['default_shipping', shipping]]) {
    if (!on) continue;
    const left = await qc(`UPDATE ga_party_addresses SET ${mark} = false, updated_by_id = $3, updated_by = $4, updated_at = now()
                            WHERE ledger_id = $1 AND ${mark} AND id <> COALESCE($2::int, 0) RETURNING id`, [ledgerId, exceptId, by.id, by.name]);
    for (const row of left) {
      await gaAudit(qc, { bookId, entity: 'party_address', entityId: row.id, action: 'edit', userId: by.id, userName: by.name,
        before: { [mark]: true }, after: { [mark]: false } });
    }
  }
}

// A party ledger's addresses (GET /general-accounting/trade/addresses?book&ledger): active first, then by label. With none, and a link to an
// ERP customer or vendor, `erp_suggestion` is a first address made from what the ERP holds (a customer's city, state and GSTIN; a vendor's
// address, city, state and GSTIN), unsaved: a starting point the screen offers, never a link. `states` names the GST state codes, for the
// ledger form's picker (plan 2026-11-23 Task 21). A read writes nothing.
export async function gaPartyAddresses(rd, bookId, ledgerId) {
  const ledger = await gaPartyLedgerOf(rd, bookId, gaIdOf(ledgerId));
  if (!ledger) throw gaBad("That isn't a party's ledger of this book.", 'ledger');
  const addresses = await rd(`SELECT ${ADDRESS_COLS} FROM ga_party_addresses WHERE ledger_id = $1 ORDER BY active DESC, lower(label), id`, [ledger.id]);
  let suggestion = null;
  if (!addresses.length && ledger.party_id != null && (ledger.party_type === 'customer' || ledger.party_type === 'vendor')) {
    const erp = ledger.party_type === 'customer'
      ? (await rd('SELECT name, NULL::text AS address, city, state, NULL::text AS state_code, gstin FROM customers WHERE id = $1', [ledger.party_id]))[0]
      : (await rd('SELECT name, address, city, state, state_code, gstin FROM vendors WHERE id = $1', [ledger.party_id]))[0];
    if (erp) {
      const gstin = typeof erp.gstin === 'string' && gaIsGstin(gaTaxId(erp.gstin)) ? gaTaxId(erp.gstin) : null;
      const cut = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().replace(/\s+/g, ' ').slice(0, n) : null);
      suggestion = {
        label: 'From the ERP', print_name: cut(erp.name, 200), line1: cut(erp.address, 100), line2: null, place: cut(erp.city, 50), pin: null,
        state_code: (/^[0-9]{2}$/.test(erp.state_code ?? '') ? erp.state_code : null) ?? gaMigStateCode(erp.state) ?? (gstin ? gaStateOfGstin(gstin) : null),
        gstin, default_billing: true, default_shipping: true,
      };
    }
  }
  return { ledger: { id: ledger.id, name: ledger.name, side: ledger.side }, addresses, erp_suggestion: suggestion, states: GA_IN_STATES };
}

// Add an address to a party ledger (POST /general-accounting/trade/addresses): { book_id, ledger_id, label, print_name, line1, line2,
// place, pin, state_code, gstin, phone, email, default_billing, default_shipping }. A blank GSTIN takes the ledger's where the address is in
// that GSTIN's state (or names none; never for Tally's), a blank state the GSTIN's. Marking a default takes it from the ledger's other addresses. Answers { address }. `source` is where it came from: 'ui', or
// 'tally' for the Tally ledger import's proposals (ga-migration.js gaMigCommitMaster), whose audit row then says 'import'.
export async function gaCreatePartyAddress(qc, oc, input, actor, { source = 'ui' } = {}) {
  if (!['ui', 'tally'].includes(source)) throw new Error(`gaCreatePartyAddress: source is ui or tally, not ${JSON.stringify(source)}`);
  const by = gaWho(actor);
  const body = gaTradeBody(input);
  const bookId = gaBookOfBody(body);
  const ledger = await gaPartyLedgerOf(qc, bookId, gaIdOf(body.ledger_id));
  if (!ledger) throw gaBad("That isn't a party's ledger of this book.", 'ledger_id');
  let a = gaCleanPartyAddress(body);
  // A blank GSTIN takes the ledger's only where the address is in that GSTIN's state (or names no state), and never for an address read from
  // Tally, which carries the registration of its state or none (final review C2): an address in another state with no registration of its
  // own is kept without a GSTIN, not refused.
  const ledgerGstin = typeof ledger.gstin === 'string' && gaIsGstin(gaTaxId(ledger.gstin)) ? gaTaxId(ledger.gstin) : null;
  if (a.gstin == null && ledgerGstin && source !== 'tally' && (a.state_code == null || a.state_code === gaStateOfGstin(ledgerGstin))) {
    a = { ...a, gstin: ledgerGstin };
  }
  a = gaSettleAddressState(a);
  await gaTakeDefaults(qc, oc, { bookId, ledgerId: ledger.id, billing: a.default_billing && a.active, shipping: a.default_shipping && a.active, by });
  const row = await oc(
    `INSERT INTO ga_party_addresses (book_id, ledger_id, label, print_name, line1, line2, place, pin, state_code, gstin, phone, email,
                                     default_billing, default_shipping, active, source, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $18, $16, $17) RETURNING ${ADDRESS_COLS}`,
    [bookId, ledger.id, a.label, a.print_name, a.line1, a.line2, a.place, a.pin, a.state_code, a.gstin, a.phone, a.email, a.default_billing,
      a.default_shipping, a.active, by.id, by.name, source]);
  await gaAudit(qc, { bookId, entity: 'party_address', entityId: row.id, action: 'create', userId: by.id, userName: by.name, after: row,
    source: source === 'tally' ? 'import' : 'ui' });
  return { address: row };
}

// Change an address (PUT /general-accounting/trade/addresses/:id): any of its fields; what is not sent stays. Answers { address }.
export async function gaUpdatePartyAddress(qc, oc, id, input, actor) {
  const by = gaWho(actor);
  const addressId = gaIdOf(id);
  if (addressId == null) throw gaError(404, 'GA_NOT_FOUND');
  const body = gaTradeBody(input);
  const was = await oc(`SELECT ${ADDRESS_COLS} FROM ga_party_addresses WHERE id = $1 FOR UPDATE`, [addressId]);
  if (!was) throw gaError(404, 'GA_NOT_FOUND');
  const a = gaSettleAddressState(gaCleanPartyAddress(body, was));
  await gaTakeDefaults(qc, oc, { bookId: was.book_id, ledgerId: was.ledger_id, exceptId: addressId,
    billing: a.default_billing && a.active && !was.default_billing, shipping: a.default_shipping && a.active && !was.default_shipping, by });
  const row = await oc(
    `UPDATE ga_party_addresses SET label = $2, print_name = $3, line1 = $4, line2 = $5, place = $6, pin = $7, state_code = $8, gstin = $9,
            phone = $10, email = $11, default_billing = $12, default_shipping = $13, active = $14, updated_by_id = $15, updated_by = $16,
            updated_at = now()
      WHERE id = $1 RETURNING ${ADDRESS_COLS}`,
    [addressId, a.label, a.print_name, a.line1, a.line2, a.place, a.pin, a.state_code, a.gstin, a.phone, a.email, a.default_billing,
      a.default_shipping, a.active, by.id, by.name]);
  await gaAudit(qc, { bookId: was.book_id, entity: 'party_address', entityId: addressId, action: 'edit', userId: by.id, userName: by.name, before: was, after: row });
  return { address: row };
}

// ── The item lookup the pickers read (§8.2) ───────────────────────────────────────────────────

// One source's items as a line takes them: { source, id, code, name, party_item_code, kind, customer_id, customer_name, active, erp_hsn,
// erp_unit }. `where` and `order` are SQL over the source's alias; the ERP's `active` is 1 or 0.
const ITEM_SELECT = Object.freeze({
  product: `SELECT 'product' AS source, p.id, p.code, p.name, p.party_item_code, COALESCE(btrim(p.product_type), '') AS kind, p.customer_id,
                   c.name AS customer_name, (p.active <> 0) AS active, NULL::text AS erp_hsn, NULL::text AS erp_unit
              FROM products p LEFT JOIN customers c ON c.id = p.customer_id`,
  material: `SELECT 'material' AS source, m.id, m.code, m.name, NULL::text AS party_item_code, m.category AS kind, NULL::int AS customer_id,
                    NULL::text AS customer_name, (COALESCE(m.active, 1) <> 0) AS active, m.hsn_code AS erp_hsn, m.unit AS erp_unit
               FROM materials m`,
  tool: `SELECT 'tool' AS source, t.id, t.code, t.title AS name, NULL::text AS party_item_code, t.family AS kind, NULL::int AS customer_id,
                NULL::text AS customer_name, (t.active <> 0) AS active, NULL::text AS erp_hsn, NULL::text AS erp_unit
           FROM tools t`,
});
const ITEM_MATCH = Object.freeze({
  product: `(lower(p.code) LIKE $1 OR lower(p.name) LIKE $1 OR lower(COALESCE(p.party_item_code, '')) LIKE $1)`,
  material: `(lower(COALESCE(m.code, '')) LIKE $1 OR lower(m.name) LIKE $1)`,
  tool: `(lower(t.code) LIKE $1 OR lower(t.title) LIKE $1)`,
});
const ITEM_ACTIVE_NAME = Object.freeze({ product: '(p.active <> 0) DESC, lower(p.name), p.id', material: '(COALESCE(m.active, 1) <> 0) DESC, lower(m.name), m.id',
  tool: '(t.active <> 0) DESC, lower(t.title), t.id' });

// What fills an item line in this book (§8.3): its kind defaults, its per-item overrides (Map 'source:id'), and the UQC of each HSN code
// of its list (Map code → UQC).
export async function gaTradeFillFacts(rd, bookId) {
  const defaults = await rd('SELECT item_source, item_kind, hsn_sac, unit, uqc FROM ga_item_defaults WHERE book_id = $1', [bookId]);
  const overrides = new Map((await rd('SELECT item_source, item_id, hsn_sac, unit, uqc FROM ga_item_overrides WHERE book_id = $1', [bookId]))
    .map(o => [gaItemKey(o.item_source, o.item_id), o]));
  const hsnUqc = new Map((await rd('SELECT code, uqc FROM ga_hsn_codes WHERE book_id = $1 AND uqc IS NOT NULL AND active', [bookId]))
    .map(h => [h.code, h.uqc]));
  return { defaults, overrides, hsnUqc };
}
export const gaWithFill = (item, facts) => ({
  ...item, fill: gaItemTaxFill({ item, override: facts.overrides.get(gaItemKey(item.source, item.id)) ?? null, defaults: facts.defaults, hsnUqc: facts.hsnUqc }),
});

// The items a picker offers (GET /general-accounting/trade/items?book&party&side&scope&q&limit), §8.2: on a sale, scope 'party' gives the
// products of the ERP customer the party's ledger links to (active first) — none, with `no_customer`, for a party with no customer link —
// and scope 'all' every product (the party's first), then the materials, then the tools. A purchase opens on the materials, then the
// tools, then the products. `q` finds a code, a name or a party item code, capitals or small. Each item says whether it is the party's
// (`mine`) and carries the HSN/SAC, unit and UQC it fills (`fill`). At most `limit` (50, up to 200).
export async function gaTradeItems(rd, bookId, { partyLedgerId = null, side = 'sales', scope = 'party', q = '', limit = 50 } = {}) {
  if (side !== 'sales' && side !== 'purchase') throw gaBad('side is sales or purchase.', 'side');
  if (scope !== 'party' && scope !== 'all') throw gaBad('scope is party or all.', 'scope');
  const max = Math.min(Math.max(Number.isSafeInteger(limit) ? limit : 50, 1), 200);
  const partyId = gaIdOf(partyLedgerId);
  let customerId = null;
  if (partyId != null) {
    const l = (await rd('SELECT book_id, party_type, party_id FROM ga_ledgers WHERE id = $1', [partyId]))[0];
    if (!l || l.book_id !== bookId) throw gaBad("That party isn't one of this book's ledgers.", 'party');
    if (l.party_type === 'customer' && l.party_id != null) customerId = l.party_id;
  }
  const text = typeof q === 'string' ? q.trim().toLowerCase() : '';
  const like = text ? `%${text.replace(/[\\%_]/g, m => `\\${m}`)}%` : '';
  const facts = await gaTradeFillFacts(rd, bookId);
  const read = async (source, { where = [], order = ITEM_ACTIVE_NAME[source], args = [] } = {}) => {
    const conds = [`($1::text = '' OR ${ITEM_MATCH[source]})`, ...where];
    return rd(`${ITEM_SELECT[source]} WHERE ${conds.join(' AND ')} ORDER BY ${order} LIMIT ${max}`, [like, ...args]);
  };
  let rows;
  if (side === 'sales' && scope === 'party') {
    if (customerId == null) return { items: [], scope, no_customer: true };
    rows = await read('product', { where: ['p.customer_id = $2'], args: [customerId] });
  } else if (side === 'sales') {
    const products = await read('product', { order: `(p.customer_id = $2) DESC, ${ITEM_ACTIVE_NAME.product}`, args: [customerId ?? -1] });
    rows = [...products, ...await read('material'), ...await read('tool')];
  } else {
    rows = [...await read('material'), ...await read('tool'), ...await read('product')];
  }
  const items = rows.slice(0, max).map(r => gaWithFill({ ...r, mine: r.source === 'product' && customerId != null && r.customer_id === customerId }, facts));
  return { items, scope, no_customer: side === 'sales' && customerId == null };
}

// The ERP items a form's lines name, read as the item lookup reads them (gaArapContext hands them to the build): Map 'source:id' → item.
// An item the ERP doesn't hold is simply not there.
export async function gaErpItemsByKeys(rd, keys) {
  const alias = { product: 'p', material: 'm', tool: 't' };
  const bySource = new Map();
  for (const k of keys ?? []) {
    if (!ITEM_SELECT[k?.source] || !Number.isSafeInteger(k.id)) continue;
    if (!bySource.has(k.source)) bySource.set(k.source, new Set());
    bySource.get(k.source).add(k.id);
  }
  const out = new Map();
  for (const [source, ids] of bySource) {
    for (const r of await rd(`${ITEM_SELECT[source]} WHERE ${alias[source]}.id = ANY($1::int[])`, [[...ids]])) out.set(gaItemKey(source, r.id), r);
  }
  return out;
}
