// General Accounting — the ERP source adapters' shared pieces (design 2026-11-20 §8.4). Every adapter in this folder reads one kind of
// ERP document and says what voucher it makes; these are the helpers they share, so every adapter says a fingerprint, a problem, a
// state, a tax split and a party ledger the same way.
//
// The adapter interface (server/src/ga-sources/index.js lists them all):
//
//   {
//     type, label, module, voucher_type, identity: 'id' | 'key', entity: true | false, needs_confirmation, valuation, about,
//     fields: [{ key, label, kind: 'ledger' | 'bool' | 'choice' | 'ledger_map' | 'rate_per_1000', required, bank_cash, hint, … }],
//     load(ctx, { from, to, ids }) → [doc]
//     build(doc, ctx) → { voucher_type, voucher_date, narration, reference, lines, taxes, party_ledger_id, allocation_plan, notes }
//   }
//
// A doc is { source_id (text), date, fingerprint, amount_paise, party, summary, doc_ref, doc_url, gone, skip, data }: `gone` says the
// document was cancelled at the ERP ('cancelled', or null); `skip` why it is not posted at all (a GRN still in quarantine), or null;
// `data` what build needs. A document that is no longer there at all is simply not in the answer: the engine reads that as deleted.
//
// `ctx` is { read, book, entity, rule, mapping, plan, qc, oc, actor, notes }. `read(sql, params)` answers rows: the pool for a preview,
// the item's transaction for a run. `plan` is true for a preview: nothing may be written, and a party ledger that would be made is
// counted as a note instead. A run hands build the item transaction's qc / oc and the actor, and a party ledger is made then, audited.
//
// A build that cannot make its voucher throws gaIntProblem(sentence): the engine records the sentence on the document (a preview's
// "problem", a run's "failed") and goes on with the next one. Any other error is a fault of the build and fails that document too.
//
// Money is whole paise. The ERP keeps its amounts as DOUBLE PRECISION rupees, read through gaToPaise exactly once; rates are the
// ERP's percentages, read through gaRateE4 (so a rate that is not a plain decimal is a problem, never a guess).

import { createHash } from 'node:crypto';
import { gaAudit } from '../ga-audit.js';
import { GA_PARTY_GROUPS } from '../ga-groups.js';
import { gaCreateLedger } from '../ga-masters.js';
import { GA_IN_STATES, gaIsGstin, gaStateOfGstin, gaTaxId } from '../ga-tax-in.js';
import { gaHalves, gaRateE4, gaRateText, gaTaxOn } from '../ga-tax.js';
import { gaFormatINR, gaToPaise } from '../../../client/src/lib/general-accounting/money.js';

// ── Problems ──────────────────────────────────────────────────────────────────────────────────

// A document that cannot be posted as it stands, said in one plain sentence. Not a refusal of the request: the engine keeps going.
export function gaIntProblem(message) {
  return Object.assign(new Error(message), { gaIntProblem: true });
}
export const gaIntIsProblem = e => e !== null && typeof e === 'object' && e.gaIntProblem === true;

// ── Fingerprints ──────────────────────────────────────────────────────────────────────────────

// The fingerprint of what a document says, as far as the books care: a hash of the parts handed in (amounts in paise, dates,
// parties, lines), in a fixed order. Two reads of an unchanged document give the same fingerprint; any change to a part gives
// another. A document that is gone has the fingerprint GA_INT_GONE, so "deleted, and the posting kept" is a state a person can
// accept like any other.
export const GA_INT_GONE = 'gone';
export function gaIntFingerprint(parts) {
  return `v1:${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 40)}`;
}

// ── Reading the ERP ───────────────────────────────────────────────────────────────────────────

// A timestamp column as the plant's day, 'YYYY-MM-DD' (the plant keeps Indian time).
export const gaIntPlantDay = column => `to_char((${column}) AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')`;

// A float the ERP keeps in rupees, as whole paise (gaToPaise: the one door), and a rate as text NUMERIC takes (null for none).
export const gaIntPaise = value => gaToPaise(value);
export function gaIntRateE4(rate, what) {
  if (rate == null) return 0;
  try { return gaRateE4(typeof rate === 'number' ? Number(rate.toFixed(4)) : rate); } catch {
    throw gaIntProblem(`${what} has a GST rate of ${rate}%, which isn't a rate General Accounting can read.`);
  }
}
export const gaIntRateText = e4 => gaRateText(e4);
export const gaIntPct = e4 => `${gaRateText(e4).replace(/\.?0+$/, '')}%`;

// The where-clause of a load: the ids asked for, or the days. `col` is the SQL of the document's id; `day` the SQL of its day.
// Answers [sql, params], the params starting at $<from>.
export function gaIntWindow({ from, to, ids }, { col, day, at = 1 }) {
  if (Array.isArray(ids)) return [`${col}::text = ANY($${at}::text[])`, [ids.map(String)]];
  return [`${day} >= $${at}::text AND ${day} <= $${at + 1}::text`, [from, to]];
}

// ── States and tax ────────────────────────────────────────────────────────────────────────────

const GA_STATE_BY_NAME = new Map(Object.entries(GA_IN_STATES).map(([code, name]) => [name.toLowerCase().replace(/[^a-z]/g, ''), code]));

// A party's GST state code: from its GSTIN, else a two-digit code it carries, else its state's name ('Punjab' → '03'). null when
// none of them says.
export function gaIntStateCode({ gstin = null, state_code = null, state = null } = {}) {
  if (gaIsGstin(gstin)) return gaStateOfGstin(gstin);
  if (typeof state_code === 'string' && /^[0-9]{2}$/.test(state_code.trim())) return state_code.trim();
  if (typeof state === 'string' && state.trim()) return GA_STATE_BY_NAME.get(state.toLowerCase().replace(/[^a-z]/g, '')) ?? null;
  return null;
}
export const gaIntGstin = value => (gaIsGstin(value) ? gaTaxId(value) : null);

// `total` (whole paise, >= 0) spread over `weights` (numbers >= 0) by the largest remainder, so the parts add up to the total
// exactly and none is negative. All weights zero: the whole goes to the first part. PURE.
export function gaIntApportion(total, weights) {
  if (!weights.length) return [];
  const sum = weights.reduce((s, w) => s + w, 0);
  if (sum <= 0 || total === 0) return weights.map((_, i) => (i === 0 ? total : 0));
  const raw = weights.map(w => (total * w) / sum);
  const parts = raw.map(Math.floor);
  let left = total - parts.reduce((s, p) => s + p, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, i] of order) { if (left <= 0) break; parts[i] += 1; left -= 1; }
  return parts;
}

// A document's items grouped by GST rate, each with its taxable value and the GST the rate gives on it: [{ rate_e4, taxable_paise,
// hsn, tax_paise }] in the order the rates first appear. `items` are [{ amount_paise, rate_e4, hsn }]. PURE.
export function gaIntRateGroups(items) {
  const groups = new Map();
  for (const item of items) {
    const g = groups.get(item.rate_e4) ?? { rate_e4: item.rate_e4, taxable_paise: 0, hsn: item.hsn ?? null };
    g.taxable_paise += item.amount_paise;
    if (!g.hsn && item.hsn) g.hsn = item.hsn;
    groups.set(item.rate_e4, g);
  }
  return [...groups.values()].map(g => ({ ...g, tax_paise: g.taxable_paise > 0 ? gaTaxOn(g.taxable_paise, gaRateText(g.rate_e4)) : 0 }));
}

// The document's own CGST, SGST and IGST (what the invoice or bill says), spread over its rate groups in proportion to the tax each
// rate gives, so the tax rows add up to the document's tax to the paisa however the ERP rounded it. PURE.
export function gaIntSpreadTax(groups, { cgst_paise, sgst_paise, igst_paise }) {
  const weights = groups.map(g => (g.tax_paise > 0 ? g.tax_paise : 0));
  const any = weights.some(w => w > 0);
  const by = any ? weights : groups.map(g => g.taxable_paise);
  const cgst = gaIntApportion(cgst_paise, by);
  const sgst = gaIntApportion(sgst_paise, by);
  const igst = gaIntApportion(igst_paise, by);
  return groups.map((g, i) => ({ ...g, cgst_paise: cgst[i], sgst_paise: sgst[i], igst_paise: igst[i] }));
}

// One total tax cut by where the supply is: intra-state halves (the odd paisa to CGST) or IGST. PURE.
export function gaIntSplitTax(tax_paise, intra) {
  return intra ? { ...gaHalves(tax_paise), igst_paise: 0 } : { cgst_paise: 0, sgst_paise: 0, igst_paise: tax_paise };
}

// ── Lines ─────────────────────────────────────────────────────────────────────────────────────

// A voucher line, in the shape gaCreateTaxedDraft takes. A side of zero paise is no line at all (the caller filters).
export const gaIntDr = (ledger_id, paise, more = {}) => ({ ledger_id, debit_paise: paise, credit_paise: 0, ...more });
export const gaIntCr = (ledger_id, paise, more = {}) => ({ ledger_id, debit_paise: 0, credit_paise: paise, ...more });
// A signed amount on a ledger: positive is a debit, negative a credit, zero nothing.
export const gaIntSigned = (ledger_id, paise, more = {}) => (paise > 0 ? [gaIntDr(ledger_id, paise, more)] : paise < 0 ? [gaIntCr(ledger_id, -paise, more)] : []);

// Lines are balanced or the document is a problem: the sentence names the two sides. PURE.
export function gaIntBalanced(lines, what) {
  const dr = lines.reduce((s, l) => s + l.debit_paise, 0);
  const cr = lines.reduce((s, l) => s + l.credit_paise, 0);
  if (dr !== cr) {
    throw gaIntProblem(`${what} doesn't add up: its debits come to ${gaFormatINR(dr)} and its credits to ${gaFormatINR(cr)}.`);
  }
  if (lines.length < 2 || dr === 0) throw gaIntProblem(`${what} has no amount to post.`);
  return lines;
}

// ── The rule's ledgers ────────────────────────────────────────────────────────────────────────

// A ledger the rule's mapping names, or the problem that it names none. `field` is the mapping key, `what` what it is for.
export function gaIntLedger(ctx, field, what) {
  const id = ctx.mapping?.[field];
  if (Number.isInteger(id) && id > 0) return id;
  throw gaIntProblem(`The ${ctx.rule?.name ?? 'posting'} rule names no ledger for ${what}. Choose one in Integrations › Rules.`);
}
// A ledger from one of the mapping's maps (a pay channel's, a payment mode's), else the fallback field's, else the problem.
export function gaIntMappedLedger(ctx, mapField, key, fallbackField, what) {
  const map = ctx.mapping?.[mapField];
  const id = map && typeof map === 'object' ? map[key] : null;
  if (Number.isInteger(id) && id > 0) return id;
  return gaIntLedger(ctx, fallbackField, what);
}

// ── Party ledgers ─────────────────────────────────────────────────────────────────────────────

// The advisory lock space of party ledgers made by a run (one per book, party type and party id): two runs that meet a new customer at
// once make its ledger once. Taken inside the item's transaction, after the document's own lock (764301, ga-integrations.js) and
// before gaCreateTaxedDraft takes the voucher source lock (764101), the number series and the voucher; nothing takes them the other
// way round. (764102 is Receivables' party-bill lock, a different space.)
export const GA_INT_PARTY_LOCK = 764302;

// The book's ledger for an ERP customer or vendor (design §8.4): the ledger linked to it (party_type / party_id), else one made for it
// under Sundry Debtors or Sundry Creditors when the rule says so (mapping.create_parties), through gaCreateLedger (audited), with a
// second audit row saying which rule made it. A preview makes nothing and says what a run would make (ctx.notes). A ledger of the
// same name that is linked to nothing is never taken over: the person links it (Setup › Chart of accounts) or renames it.
// Answers the ledger id (0 in a preview, for a ledger that would be made).
export async function gaIntPartyLedger(ctx, { party_type, party_id, name }) {
  const where = party_type === 'customer' ? 'customer' : 'vendor';
  const group = party_type === 'customer' ? GA_PARTY_GROUPS[0] : GA_PARTY_GROUPS[1];
  if (!ctx.plan) {
    await ctx.qc('SELECT pg_advisory_xact_lock($1, hashtext($2))', [GA_INT_PARTY_LOCK, `${ctx.book.id}:${party_type}:${party_id}`]);
  }
  const read = ctx.plan ? ctx.read : ctx.qc;
  const [linked] = await read(
    'SELECT id, name, active FROM ga_ledgers WHERE book_id = $1 AND party_type = $2 AND party_id = $3', [ctx.book.id, party_type, party_id]);
  if (linked) {
    if (!linked.active) throw gaIntProblem(`${linked.name}, the ledger of the ERP ${where} ${name}, is switched off and takes no new postings.`);
    return linked.id;
  }
  if (ctx.mapping?.create_parties !== true) {
    throw gaIntProblem(`${name} has no ledger in ${ctx.book.name} linked to the ERP ${where}. Link one in Setup › Chart of accounts, `
      + `or let the rule make party ledgers (Integrations › Rules).`);
  }
  const clean = String(name ?? '').replace(/\s+/g, ' ').trim() || `ERP ${where} ${party_id}`;
  const [clash] = await read('SELECT id, party_type FROM ga_ledgers WHERE book_id = $1 AND lower(name) = lower($2)', [ctx.book.id, clean]);
  if (clash) {
    throw gaIntProblem(`A ledger named ${clean} is already in ${ctx.book.name} but isn't linked to the ERP ${where}. `
      + 'Link it to the ERP party in Setup › Chart of accounts (or rename it), then run again.');
  }
  const [home] = await read('SELECT id FROM ga_groups WHERE book_id = $1 AND lower(name) = lower($2) ORDER BY id LIMIT 1', [ctx.book.id, group]);
  if (!home) throw gaIntProblem(`${ctx.book.name} has no ${group} group to put a new party ledger under.`);
  if (ctx.plan) {
    ctx.notes?.push(`Makes the ledger "${clean}" under ${group}`);
    return 0;
  }
  const ledger = await gaCreateLedger(ctx.qc, ctx.oc, {
    book_id: ctx.book.id, group_id: home.id, name: clean, party_type, party_id,
    notes: `Made by Integrations for the ERP ${where} #${party_id} (${ctx.rule.name}, version ${ctx.rule.version}).`,
  }, ctx.actor);
  await gaAudit(ctx.qc, {
    bookId: ctx.book.id, entity: 'ledger', entityId: ledger.id, action: 'automation', userId: ctx.actor.id, userName: ctx.actor.name,
    source: 'automation', reason: `Made for the ERP ${where} ${clean} by the ${ctx.rule.name} rule, version ${ctx.rule.version}`,
    after: { party_type, party_id, rule_id: ctx.rule.id, rule_version: ctx.rule.version, source_type: ctx.rule.source_type },
  });
  ctx.notes?.push(`Made the ledger "${clean}" under ${group}`);
  return ledger.id;
}

// The open bill a receipt or payment settles, for its allocation plan: the GA bill raised by the voucher posted from the ERP invoice
// or purchase bill it names (its source link), else an open bill of the party's whose reference is that document's number. null when
// neither is found, and the money goes by Auto (oldest first). Read only.
export async function gaIntBillFor(ctx, { ledger_id, source_type, source_id, refs }) {
  if (!ledger_id) return null;
  const read = ctx.plan ? ctx.read : ctx.qc;
  if (source_type && source_id != null) {
    const [byLink] = await read(
      `SELECT b.id FROM ga_source_links s JOIN ga_bills b ON b.voucher_id = s.voucher_id AND b.book_id = s.book_id
        WHERE s.book_id = $1 AND s.source_type = $2 AND s.source_id = $3 AND b.ledger_id = $4 AND b.status = 'open'
        ORDER BY b.id LIMIT 1`, [ctx.book.id, source_type, String(source_id), ledger_id]);
    if (byLink) return byLink.id;
  }
  const names = (refs ?? []).filter(r => typeof r === 'string' && r.trim()).map(r => r.trim().toLowerCase());
  if (!names.length) return null;
  const [byRef] = await read(
    `SELECT id FROM ga_bills WHERE book_id = $1 AND ledger_id = $2 AND status = 'open' AND lower(bill_ref) = ANY($3::text[])
      ORDER BY bill_date, id LIMIT 1`, [ctx.book.id, ledger_id, names]);
  return byRef ? byRef.id : null;
}
