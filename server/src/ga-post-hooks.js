// General Accounting — what happens beside a posting (design 2026-11-20 §8.0 item 6, §8.2). gaPostLocked (ga-vouchers.js) calls
// one of these in the posting's own transaction, once the voucher is posted and the audit row of the post is written:
//
//   gaAfterPost(qc, oc, voucher, lines, actor)            a voucher that is not a reversal posted. `voucher` is the voucher as
//                                                         the API says it (money in paise, its number, its allocation_plan and
//                                                         party_ledger_id), `lines` its lines as gaLinesOf reads them (in paise,
//                                                         with their bill details and dims), `actor` who posted it
//                                                         ({ id, name, roles }).
//   gaAfterReverse(qc, oc, originalId, reversal, actor)   a reversal posted: `originalId` is the id of the voucher it reverses,
//                                                         now marked reversed; `reversal` is the posted reversal, as the API says
//                                                         it. A reversal never calls gaAfterPost.
//
// Both use the transaction's `qc` / `oc` and nothing else (the pool is one client on Vercel), and whatever they write commits or
// rolls back with the posting: a hook that throws refuses the posting, its number included.
//
// This file is the bill-wise sub-ledger of Receivables and payables (S2, design §8.2). It imports nothing that reaches back into
// ga-vouchers.js, which imports it.
//
// ── The model ──────────────────────────────────────────────────────────────────────────────────────────────────────
// A party ledger (a customer's, a vendor's or an employee's, or one filed under Sundry Debtors or Sundry Creditors) has a SIDE:
// receivable (a customer, or a ledger under Sundry Debtors) or payable (a vendor or an employee, or a ledger under Sundry
// Creditors). Linked to a customer or a vendor, the link decides; otherwise the group does (gaArapPartySides).
//   • A RAISING line is a debit on a receivable party or a credit on a payable one: it makes a bill (ga_bills) for its amount,
//     on the party's side: ref = the line's bill_ref, or the voucher's number; dated the line's bill_date or the voucher's
//     date; due on the line's due_date, or the bill date plus the party's credit days, or the bill date. Its kind follows the
//     voucher's type (sales → invoice, purchase → bill, debit_note, credit_note, opening; anything else → other). A ref the party
//     already has live is kept apart by the voucher's number ("GB/114 (CI-PU-2627-0003)"), so a posting never fails on it.
//   • A SETTLING line is the other way round: its money is spread over the party's open bills by the voucher's allocation_plan
//     (ga_allocations): { mode: 'auto' } the oldest first (the earliest due date, then bill date, then ref); { mode: 'pick',
//     bills: [{ bill_id, amount_paise }] } the bills named, each trimmed to what it still owes and to the money there is; no plan:
//     a settling line whose bill_ref names one of the party's open bills settles that bill (Tally's Agst Ref by name), and the
//     rest of its money stays ON ACCOUNT. Never a hard block: an over-allocation is trimmed, a short payment leaves the bill part
//     open, and money with nothing to settle is an advance on account.
//   • An Auto plan also turns the other way: the bills a voucher RAISES take the party's money already on account (advances and
//     unallocated receipts or payments of earlier entries), oldest entry first.
// So, for every party ledger, at every moment and as on any day:  open bills − money on account = the ledger's balance (signed for
// its side). ga-pg-arap.test.js proves it after every scenario.
//
// A reversal (gaAfterReverse) cancels the bills the original raised, undoing every allocation on them (that money goes back on
// account), and undoes the allocations the original made (those bills open again). Each undone allocation names the reversal
// (undone_by_voucher_id), so a report as on a day before the reversal counts it as it then stood. Allocations can be undone and
// made again later (gaArapAllocate, gaArapUndoAllocation: POST /general-accounting/allocations and …/undo) without reversing anything.
//
// A lower-deduction certificate (ga_tds_certificates) used by a purchase bill is consumed when the bill posts and given back when
// it is reversed, in the same transaction.
//
// ── Locks ──────────────────────────────────────────────────────────────────────────────────────────────────────────
// Every write to a party's bills or allocations first takes that party's advisory lock (gaArapLockParties: 764102, one per ledger,
// in ledger id order, all at once), then reads the bills it needs FOR UPDATE in one statement. A posting reaches here holding its
// number series and its voucher row; the allocation routes take nothing before the party locks. So two writers of one party wait
// at its lock, a writer never holds a bill another is waiting for, and no cycle can form.
//
// ── The audit ──────────────────────────────────────────────────────────────────────────────────────────────────────
// Every bill made or cancelled and every allocation made or undone is an audit row (entity 'bill', 'allocation' or
// 'tds_certificate'), in the name of the person whose posting or request did it: source 'system' for what a posting does, 'ui' for
// what the allocation routes do. Nothing is written with entity 'voucher': the voucher's own trail is ga-vouchers.js'.

import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { GA_PARTY_GROUPS } from './ga-groups.js';
import { gaIdOf, gaOptionalText } from './ga-masters.js';
import { gaArapAddDays, gaArapBillOrder, gaArapPlanAuto, gaArapPlanPick } from '../../client/src/lib/general-accounting/arap.js';
import { GA_MAX_PAISE, gaFromPaise, gaToPaise } from '../../client/src/lib/general-accounting/money.js';

// ga-groups.js lists them debtors first, then creditors (its own test pins the order).
const [GA_DEBTORS, GA_CREDITORS] = GA_PARTY_GROUPS.map(name => name.toLowerCase());
const GA_PARTY_LOCK = 764102;               // the advisory lock space of a party's bills (ga-vouchers.js' sources use 764101)
const GA_BILL_REF_MAX = 100;                // ga-vouchers.js GA_BILL_REF_MAX, the bill ref a line takes
const GA_REASON_MAX = 500;
const GA_PICKS_MAX = 200;

// A bill's kind from the type of the voucher that raises it.
const GA_BILL_KIND = Object.freeze({ sales: 'invoice', purchase: 'bill', debit_note: 'debit_note', credit_note: 'credit_note', opening: 'opening' });
export const gaArapBillKind = type => (Object.prototype.hasOwnProperty.call(GA_BILL_KIND, type) ? GA_BILL_KIND[type] : 'other');

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});

// ── Sides ────────────────────────────────────────────────────────────────────────────────────

// The ONE definition of "whose side is this party on", as SQL: two CTEs for a WITH RECURSIVE, `ga_walk` (each group of the book
// and the party group it sits under, if any) and `ga_party` (each ledger of the book, id and side, side NULL for a ledger that is
// no party). Linked to an ERP customer, receivable; to a vendor, payable; an employee sub-ledger, by its group and payable
// otherwise; unlinked, by the party group it sits under (or under a group below it). `b`, `d` and `c` are the placeholders of the
// book id and of the two party groups' names in lower case (GA_ARAP_PARTY_GROUP_NAMES, in that order). The post hooks, the entry
// forms and every report read sides through this, so the bills and the reports can never disagree about a party.
export const GA_ARAP_PARTY_GROUP_NAMES = Object.freeze([GA_DEBTORS, GA_CREDITORS]);
export function gaArapPartyCte(b, d, c) {
  return `ga_walk AS (
       SELECT g.id, CASE lower(g.name) WHEN ${d} THEN 'receivable' WHEN ${c} THEN 'payable' END AS side
         FROM ga_groups g WHERE g.book_id = ${b} AND g.parent_id IS NULL
       UNION
       SELECT g.id, COALESCE(w.side, CASE lower(g.name) WHEN ${d} THEN 'receivable' WHEN ${c} THEN 'payable' END)
         FROM ga_groups g JOIN ga_walk w ON g.parent_id = w.id
        WHERE g.book_id = ${b}
     ),
     ga_party AS (
       SELECT l.id,
              CASE WHEN l.party_type = 'customer' THEN 'receivable'
                   WHEN l.party_type = 'vendor' THEN 'payable'
                   WHEN l.party_type = 'employee' THEN COALESCE(w.side, 'payable')
                   ELSE w.side END AS side
         FROM ga_ledgers l LEFT JOIN ga_walk w ON w.id = l.group_id
        WHERE l.book_id = ${b}
     )`;
}

// The side of each party ledger asked about, as a Map of ledger id -> 'receivable' | 'payable' (a ledger that is no party is not
// in it). `ledgerIds` null asks about every ledger of the book. `qc` is the transaction's, or the pool's q for a read route.
export async function gaArapPartySides(qc, bookId, ledgerIds = null) {
  if (Array.isArray(ledgerIds) && ledgerIds.length === 0) return new Map();
  const rows = await qc(
    `WITH RECURSIVE ${gaArapPartyCte('$1', '$2', '$3')}
     SELECT id, side FROM ga_party WHERE side IS NOT NULL AND ($4::int[] IS NULL OR id = ANY($4::int[]))`,
    [bookId, ...GA_ARAP_PARTY_GROUP_NAMES, ledgerIds]);
  return new Map(rows.map(r => [r.id, r.side]));
}

// Whether a line raises a bill on its party's side, or settles one.
export const gaArapRaises = (side, line) => (side === 'receivable' ? line.debit_paise > 0 : line.credit_paise > 0);

// The parties' advisory locks, every one at once, in ledger id order (see the header).
export async function gaArapLockParties(oc, bookId, ledgerIds) {
  for (const id of [...new Set(ledgerIds)].sort((a, b) => a - b)) {
    await oc('SELECT pg_advisory_xact_lock($1, hashtext($2))', [GA_PARTY_LOCK, `${bookId}:${id}`]);
  }
}

// ── Rows as the API says them ────────────────────────────────────────────────────────────────

const GA_BILL_COLS = 'id, book_id, ledger_id, side, bill_ref, bill_date, due_date, amount, voucher_id, line_no, kind, status, cancelled_by_voucher_id';
const GA_ALLOC_COLS = 'id, book_id, bill_id, voucher_id, amount, method, status, made_by_id, made_by, made_at, undone_by_id, undone_by, undone_at, undo_reason, undone_by_voucher_id';
export const gaArapBillOut = ({ amount, ...rest }) => ({ ...rest, amount_paise: gaToPaise(amount) });
export const gaArapAllocOut = ({ amount, ...rest }) => ({ ...rest, amount_paise: gaToPaise(amount) });

// Who acts: { id, name }. A write with nobody to blame is a bug in the caller.
function gaWho(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!name) throw new Error('A bill or allocation write needs to know who is acting: pass { id, name }');
  return { id: Number.isSafeInteger(actor.id) ? actor.id : null, name };
}

// ── Bills and allocations, the writes ────────────────────────────────────────────────────────

// What each bill still owes, from its active allocations: Map bill id -> paise. The bills are the caller's to have locked.
async function gaArapOwed(qc, billIds) {
  if (!billIds.length) return new Map();
  const rows = await qc(
    `SELECT b.id, b.amount - COALESCE((SELECT SUM(a.amount) FROM ga_allocations a WHERE a.bill_id = b.id AND a.status = 'active'), 0) AS owed
       FROM ga_bills b WHERE b.id = ANY($1::int[])`, [billIds]);
  return new Map(rows.map(r => [r.id, gaToPaise(r.owed)]));
}

// Each bill's status from what it still owes: settled at nothing, open otherwise (a cancelled bill stays cancelled). Answers the
// bills as they now stand, by id.
async function gaArapRefreshBills(qc, billIds) {
  if (!billIds.length) return new Map();
  const rows = await qc(
    `UPDATE ga_bills b
        SET status = CASE WHEN b.amount - COALESCE((SELECT SUM(a.amount) FROM ga_allocations a WHERE a.bill_id = b.id AND a.status = 'active'), 0) <= 0
                          THEN 'settled' ELSE 'open' END
      WHERE b.id = ANY($1::int[]) AND b.status <> 'cancelled'
      RETURNING ${GA_BILL_COLS}`, [[...new Set(billIds)]]);
  return new Map(rows.map(r => [r.id, gaArapBillOut(r)]));
}

// One allocation of `amount_paise` of voucher `voucherId`'s money to a bill, with its audit row. The caller holds the party's lock
// and the bill FOR UPDATE, and has trimmed the amount to what the bill owes and to the money there is.
async function gaArapAllocateOne(qc, oc, { bookId, billId, voucherId, amountPaise, method }, by, source) {
  const row = await oc(
    `INSERT INTO ga_allocations (book_id, bill_id, voucher_id, amount, method, made_by_id, made_by, created_by_id, created_by)
     VALUES ($1, $2, $3, $4::numeric, $5, $6, $7, $6, $7) RETURNING ${GA_ALLOC_COLS}`,
    [bookId, billId, voucherId, gaFromPaise(amountPaise), method, by.id, by.name]);
  const allocation = gaArapAllocOut(row);
  await gaAudit(qc, { bookId, entity: 'allocation', entityId: row.id, action: 'create', userId: by.id, userName: by.name, source, after: allocation });
  return allocation;
}

// Undo an active allocation, with its audit row: the bill it was on owes that money again, and the voucher it came from has it on
// account again. `byVoucherId` is the reversal that undid it, or null for a person's undo.
async function gaArapUndoOne(qc, oc, allocation, by, { reason, byVoucherId = null, source }) {
  const row = await oc(
    `UPDATE ga_allocations SET status = 'undone', undone_by_id = $2, undone_by = $3, undone_at = now(), undo_reason = $4, undone_by_voucher_id = $5
      WHERE id = $1 AND status = 'active' RETURNING ${GA_ALLOC_COLS}`,
    [allocation.id, by.id, by.name, reason, byVoucherId]);
  if (!row) return null;
  const after = gaArapAllocOut(row);
  await gaAudit(qc, {
    bookId: row.book_id, entity: 'allocation', entityId: row.id, action: 'undo', userId: by.id, userName: by.name, reason, source,
    before: allocation, after,
  });
  return after;
}

// A ref the party already has live (capitals aside), or that this posting has just given out, is kept apart by the voucher's
// number, and then by the line number: a posting never fails on a ref. The base is cut so the whole fits a bill ref.
function gaArapUniqueRef(base, taken, number, lineNo) {
  const fit = (text, tail) => `${text.slice(0, Math.max(1, GA_BILL_REF_MAX - tail.length))}${tail}`;
  const candidates = [base, fit(base, ` (${number})`), fit(base, ` (${number}/${lineNo})`)];
  for (const ref of candidates) if (ref.length <= GA_BILL_REF_MAX && !taken.has(ref.toLowerCase())) return ref;
  for (let n = 2; ; n++) { const ref = fit(base, ` (${number}/${lineNo}-${n})`); if (!taken.has(ref.toLowerCase())) return ref; }
}

// The money each settling voucher still has on account with a party, other than `except`: [{ voucher_id, voucher_date, number,
// left_paise }], the oldest entry first. A voucher counts while it is posted, not reversed and not itself a reversal.
export async function gaArapCreditsOf(qc, bookId, ledgerId, side, except = null) {
  const rows = await qc(
    `SELECT v.id, v.voucher_date, v.number,
            SUM(CASE WHEN $3 = 'receivable' THEN ln.credit ELSE ln.debit END)
            - COALESCE((SELECT SUM(a.amount) FROM ga_allocations a JOIN ga_bills b ON b.id = a.bill_id
                         WHERE a.voucher_id = v.id AND a.status = 'active' AND b.ledger_id = $2), 0) AS left_amount
       FROM ga_voucher_lines ln JOIN ga_vouchers v ON v.id = ln.voucher_id
      WHERE v.book_id = $1 AND ln.ledger_id = $2 AND v.status = 'posted' AND v.reversed_by_id IS NULL AND v.reversal_of_id IS NULL
        AND v.id IS DISTINCT FROM $4::int
        AND (CASE WHEN $3 = 'receivable' THEN ln.credit ELSE ln.debit END) > 0
      GROUP BY v.id
      ORDER BY v.voucher_date, v.id`, [bookId, ledgerId, side, except]);
  return rows.map(r => ({ voucher_id: r.id, voucher_date: r.voucher_date, number: r.number, left_paise: gaToPaise(r.left_amount) }))
    .filter(r => r.left_paise > 0);
}

// ── The posting hook ─────────────────────────────────────────────────────────────────────────

// The form a voucher was entered on (ga_arap_forms), or, for a re-entry that has none of its own, the form of the voucher it
// replaces: what the hook reads a lower-deduction certificate from.
export async function gaArapFormRowOf(qc, voucherId) {
  const rows = await qc(
    `SELECT f.voucher_id, f.kind, f.tds_certificate_id, f.certificate_base
       FROM ga_arap_forms f
      WHERE f.voucher_id = $1
         OR f.voucher_id = (SELECT v.replaces_voucher_id FROM ga_vouchers v WHERE v.id = $1)
      ORDER BY (f.voucher_id = $1) DESC LIMIT 1`, [voucherId]);
  return rows[0] ?? null;
}

// A certificate's use moves by `deltaPaise` (a posting adds its base, a reversal takes it back, never below nothing), with its
// audit row.
async function gaArapCertificateMove(qc, oc, { certificateId, deltaPaise, voucher }, by, action) {
  if (certificateId == null || deltaPaise === 0) return;
  const before = await oc('SELECT id, book_id, consumed FROM ga_tds_certificates WHERE id = $1 FOR UPDATE', [certificateId]);
  if (!before) return;
  const after = await oc(
    `UPDATE ga_tds_certificates SET consumed = GREATEST(consumed + $2::numeric, 0), updated_at = now(), updated_by_id = $3, updated_by = $4
      WHERE id = $1 RETURNING id, consumed`, [certificateId, gaFromPaise(deltaPaise), by.id, by.name]);
  await gaAudit(qc, {
    bookId: before.book_id, entity: 'tds_certificate', entityId: certificateId, action, userId: by.id, userName: by.name, source: 'system',
    before: { consumed_paise: gaToPaise(before.consumed) },
    after: { consumed_paise: gaToPaise(after.consumed), voucher_id: voucher.id, number: voucher.number, base_paise: Math.abs(deltaPaise) },
  });
}

// What gaAfterPost does (see the header): the bills raised, the plan applied, the advances taken against the new bills, the
// certificate consumed. Answers { bills, allocations }, for the tests.
export async function gaArapOnPost(qc, oc, voucher, lines, actor) {
  const by = gaWho(actor);
  const bookId = voucher.book_id;
  const sides = await gaArapPartySides(qc, bookId, [...new Set(lines.map(l => l.ledger_id))]);
  const partyLines = lines.filter(l => sides.has(l.ledger_id)).map(l => ({ ...l, side: sides.get(l.ledger_id) }));
  const out = { bills: [], allocations: [] };

  if (partyLines.length) {
    const ledgerIds = [...new Set(partyLines.map(l => l.ledger_id))].sort((a, b) => a - b);
    await gaArapLockParties(oc, bookId, ledgerIds);
    const terms = new Map((await qc('SELECT id, credit_days FROM ga_ledgers WHERE id = ANY($1::int[])', [ledgerIds])).map(l => [l.id, l.credit_days]));

    // 1. The bills the raising lines make.
    const raising = partyLines.filter(l => gaArapRaises(l.side, l));
    if (raising.length) {
      const live = await qc(
        `SELECT ledger_id, side, lower(bill_ref) AS ref FROM ga_bills
          WHERE book_id = $1 AND ledger_id = ANY($2::int[]) AND status <> 'cancelled'`, [bookId, ledgerIds]);
      const taken = new Map();   // "<ledger>:<side>" -> Set of lower refs
      const takenOf = (ledgerId, side) => {
        const key = `${ledgerId}:${side}`;
        if (!taken.has(key)) taken.set(key, new Set());
        return taken.get(key);
      };
      for (const r of live) takenOf(r.ledger_id, r.side).add(r.ref);
      for (const line of raising) {
        const set = takenOf(line.ledger_id, line.side);
        const ref = gaArapUniqueRef(line.bill_ref || voucher.number, set, voucher.number, line.line_no);
        set.add(ref.toLowerCase());
        const billDate = line.bill_date || voucher.voucher_date;
        const days = terms.get(line.ledger_id);
        const dueDate = line.due_date || (Number.isInteger(days) && days > 0 ? gaArapAddDays(billDate, days) : billDate);
        const row = await oc(
          `INSERT INTO ga_bills (book_id, ledger_id, side, bill_ref, bill_date, due_date, amount, voucher_id, line_no, kind, created_by_id, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7::numeric, $8, $9, $10, $11, $12) RETURNING ${GA_BILL_COLS}`,
          [bookId, line.ledger_id, line.side, ref, billDate, dueDate, gaFromPaise(line.debit_paise || line.credit_paise), voucher.id, line.line_no,
            gaArapBillKind(voucher.voucher_type), by.id, by.name]);
        const bill = gaArapBillOut(row);
        await gaAudit(qc, { bookId, entity: 'bill', entityId: row.id, action: 'create', userId: by.id, userName: by.name, source: 'system', after: bill });
        out.bills.push(bill);
      }
    }

    // 2. The settling lines' money, by the plan.
    const settling = partyLines.filter(l => !gaArapRaises(l.side, l));
    const plan = voucher.allocation_plan;
    const touched = new Set();
    if (settling.length) {
      const money = new Map();        // ledger id -> paise to settle
      for (const l of settling) money.set(l.ledger_id, (money.get(l.ledger_id) ?? 0) + (l.debit_paise || l.credit_paise));
      const sideOf = new Map(settling.map(l => [l.ledger_id, l.side]));
      const open = await qc(
        `SELECT ${GA_BILL_COLS} FROM ga_bills
          WHERE book_id = $1 AND ledger_id = ANY($2::int[]) AND status = 'open' ORDER BY id FOR UPDATE`, [bookId, [...money.keys()]]);
      const owed = await gaArapOwed(qc, open.map(b => b.id));
      const bills = open.filter(b => b.side === sideOf.get(b.ledger_id))
        .map(b => ({ ...gaArapBillOut(b), outstanding_paise: owed.get(b.id) ?? 0 }));
      const give = async (bill, amountPaise, method) => {
        out.allocations.push(await gaArapAllocateOne(qc, oc, { bookId, billId: bill.id, voucherId: voucher.id, amountPaise, method }, by, 'system'));
        bill.outstanding_paise -= amountPaise;
        money.set(bill.ledger_id, money.get(bill.ledger_id) - amountPaise);
        touched.add(bill.id);
      };
      if (plan?.mode === 'pick') {
        // Each pick against the money of its own party, in the order listed.
        for (const pick of Array.isArray(plan.bills) ? plan.bills : []) {
          const bill = bills.find(b => b.id === pick.bill_id);
          if (!bill) continue;     // not one of these parties' open bills on their side: skipped (the preview said so)
          const result = gaArapPlanPick(money.get(bill.ledger_id) ?? 0, [pick], new Map([[bill.id, bill]]));
          for (const a of result.allocations) await give(bill, a.amount_paise, 'pick');
        }
      } else if (plan?.mode === 'auto') {
        for (const ledgerId of [...money.keys()].sort((a, b) => a - b)) {
          const mine = bills.filter(b => b.ledger_id === ledgerId);
          const result = gaArapPlanAuto(money.get(ledgerId), mine);
          for (const a of result.allocations) await give(mine.find(b => b.id === a.bill_id), a.amount_paise, 'auto');
        }
      } else {
        // No plan: a settling line that names one of its party's open bills settles it (Agst Ref by name).
        for (const line of settling) {
          if (!line.bill_ref) continue;
          const bill = bills.find(b => b.ledger_id === line.ledger_id && b.bill_ref.toLowerCase() === line.bill_ref.toLowerCase());
          if (!bill) continue;
          const amount = Math.min(line.debit_paise || line.credit_paise, bill.outstanding_paise, money.get(line.ledger_id) ?? 0);
          if (amount > 0) await give(bill, amount, 'pick');
        }
      }
    }

    // 3. An Auto plan: the bills this voucher raised take the party's money already on account, the oldest entry first.
    if (plan?.mode === 'auto' && out.bills.length) {
      const fresh = out.bills.filter(b => b.status !== 'cancelled');
      const owedNow = await gaArapOwed(qc, fresh.map(b => b.id));
      for (const ledgerId of [...new Set(fresh.map(b => b.ledger_id))].sort((a, b) => a - b)) {
        const mine = fresh.filter(b => b.ledger_id === ledgerId).map(b => ({ ...b, outstanding_paise: owedNow.get(b.id) ?? 0 })).sort(gaArapBillOrder);
        if (!mine.some(b => b.outstanding_paise > 0)) continue;
        for (const credit of await gaArapCreditsOf(qc, bookId, ledgerId, mine[0].side, voucher.id)) {
          const result = gaArapPlanAuto(credit.left_paise, mine);
          for (const a of result.allocations) {
            const bill = mine.find(b => b.id === a.bill_id);
            out.allocations.push(await gaArapAllocateOne(qc, oc, { bookId, billId: bill.id, voucherId: credit.voucher_id, amountPaise: a.amount_paise, method: 'auto' }, by, 'system'));
            bill.outstanding_paise -= a.amount_paise;
            touched.add(bill.id);
          }
          if (!mine.some(b => b.outstanding_paise > 0)) break;
        }
      }
    }
    await gaArapRefreshBills(qc, [...touched]);
  }

  // 4. A lower-deduction certificate the entry used.
  const form = await gaArapFormRowOf(qc, voucher.id);
  if (form?.tds_certificate_id != null) {
    await gaArapCertificateMove(qc, oc, { certificateId: form.tds_certificate_id, deltaPaise: gaToPaise(form.certificate_base), voucher }, by, 'consume');
  }
  // The order lines a sales invoice bills (design 2026-11-21 own invoicing §8.18): locked, and what is pending on them read again now this
  // posting counts, so the posting warns on the true figure; the warnings ride on the posted voucher (gaPostLocked answers it). ga-sales-
  // orders.js imports this file, so it is reached by a literal dynamic import (which the function bundle still traces).
  if (voucher.voucher_type === 'sales') {
    const { gaTradeOnPost } = await import('./ga-sales-orders.js');
    const warnings = await gaTradeOnPost(qc, oc, voucher);
    if (warnings.length) voucher.warnings = [...(voucher.warnings ?? []), ...warnings];
  }
  return out;
}

// What gaAfterReverse does (see the header). Answers { cancelled, undone }, for the tests.
export async function gaArapOnReverse(qc, oc, originalId, reversal, actor) {
  const by = gaWho(actor);
  const orig = await oc('SELECT id, book_id, number FROM ga_vouchers WHERE id = $1', [originalId]);
  const out = { cancelled: [], undone: [] };
  if (!orig) return out;
  const bookId = orig.book_id;
  const reason = `Reversed by ${reversal.number ?? 'its reversal'}`;
  const parties = (await qc(
    `SELECT b.ledger_id FROM ga_bills b WHERE b.voucher_id = $1 AND b.status <> 'cancelled'
     UNION
     SELECT b.ledger_id FROM ga_allocations a JOIN ga_bills b ON b.id = a.bill_id WHERE a.voucher_id = $1 AND a.status = 'active'`,
    [originalId])).map(r => r.ledger_id);

  if (parties.length) {
    await gaArapLockParties(oc, bookId, parties);
    // Every bill this reversal touches, raised by the original or settled by it, locked in one statement.
    await qc(
      `SELECT b.id FROM ga_bills b
        WHERE b.id IN (SELECT id FROM ga_bills WHERE voucher_id = $1 AND status <> 'cancelled'
                       UNION SELECT a.bill_id FROM ga_allocations a WHERE a.voucher_id = $1 AND a.status = 'active')
        ORDER BY b.id FOR UPDATE`, [originalId]);
    const touched = new Set();

    // 1. The bills it raised: the allocations on them undone, then the bills cancelled.
    const raised = await qc(`SELECT ${GA_BILL_COLS} FROM ga_bills WHERE voucher_id = $1 AND status <> 'cancelled' ORDER BY id`, [originalId]);
    for (const row of raised) {
      const on = await qc(`SELECT ${GA_ALLOC_COLS} FROM ga_allocations WHERE bill_id = $1 AND status = 'active' ORDER BY id`, [row.id]);
      for (const a of on) {
        const undone = await gaArapUndoOne(qc, oc, gaArapAllocOut(a), by, { reason, byVoucherId: reversal.id, source: 'system' });
        if (undone) out.undone.push(undone);
      }
      const after = await oc(
        `UPDATE ga_bills SET status = 'cancelled', cancelled_by_voucher_id = $2 WHERE id = $1 RETURNING ${GA_BILL_COLS}`, [row.id, reversal.id]);
      const bill = gaArapBillOut(after);
      await gaAudit(qc, {
        bookId, entity: 'bill', entityId: row.id, action: 'cancel', userId: by.id, userName: by.name, reason, source: 'system',
        before: gaArapBillOut(row), after: bill,
      });
      out.cancelled.push(bill);
    }

    // 2. The allocations it made on other bills: undone, and those bills open again.
    const made = await qc(`SELECT ${GA_ALLOC_COLS} FROM ga_allocations WHERE voucher_id = $1 AND status = 'active' ORDER BY id`, [originalId]);
    for (const a of made) {
      const undone = await gaArapUndoOne(qc, oc, gaArapAllocOut(a), by, { reason, byVoucherId: reversal.id, source: 'system' });
      if (undone) { out.undone.push(undone); touched.add(undone.bill_id); }
    }
    await gaArapRefreshBills(qc, [...touched]);
  }

  // 3. The certificate it consumed, given back.
  const form = await gaArapFormRowOf(qc, originalId);
  if (form?.tds_certificate_id != null) {
    await gaArapCertificateMove(qc, oc, { certificateId: form.tds_certificate_id, deltaPaise: -gaToPaise(form.certificate_base), voucher: orig }, by, 'release');
  }
  return out;
}

export async function gaAfterPost(qc, oc, voucher, lines, actor) {
  if (voucher == null || !Array.isArray(lines) || lines.length === 0) return;
  await gaArapOnPost(qc, oc, voucher, lines, actor);
}

// A reversal just posted: the receivables slice undoes what the entry did to its bills, and the integrations slice settles the
// ERP document's link of the entry it reversed (ga-integrations.js gaIntAfterReverse), so the Exceptions list, the Overview and the
// Gateway are right in the same transaction. ga-integrations.js imports ga-vouchers.js, which imports this file, so it is reached
// by a literal dynamic import (which the function bundle still traces), never a static one that would close the circle.
export async function gaAfterReverse(qc, oc, originalId, reversal, actor) {
  if (originalId == null || reversal == null) return;
  await gaArapOnReverse(qc, oc, originalId, reversal, actor);
  const { gaIntAfterReverse } = await import('./ga-integrations.js');
  await gaIntAfterReverse(qc, oc, originalId, reversal);
}

// ── Allocations made and undone later (POST /general-accounting/allocations, …/:id/undo) ───────

// The money a posted voucher still has on account with each party it settles: Map ledger id -> { side, left_paise }. The caller
// holds the parties' locks.
async function gaArapOnAccountOf(qc, bookId, voucherId) {
  const lines = await qc('SELECT ledger_id, debit, credit FROM ga_voucher_lines WHERE voucher_id = $1 ORDER BY line_no', [voucherId]);
  const sides = await gaArapPartySides(qc, bookId, [...new Set(lines.map(l => l.ledger_id))]);
  const money = new Map();
  for (const l of lines) {
    const side = sides.get(l.ledger_id);
    if (!side) continue;
    const line = { debit_paise: gaToPaise(l.debit), credit_paise: gaToPaise(l.credit) };
    if (gaArapRaises(side, line)) continue;
    const was = money.get(l.ledger_id) ?? { side, left_paise: 0 };
    was.left_paise += line.debit_paise || line.credit_paise;
    money.set(l.ledger_id, was);
  }
  if (money.size) {
    const done = await qc(
      `SELECT b.ledger_id, SUM(a.amount) AS done FROM ga_allocations a JOIN ga_bills b ON b.id = a.bill_id
        WHERE a.voucher_id = $1 AND a.status = 'active' GROUP BY b.ledger_id`, [voucherId]);
    for (const d of done) if (money.has(d.ledger_id)) money.get(d.ledger_id).left_paise -= gaToPaise(d.done);
  }
  return money;
}

// The voucher a person allocates from: this book's, posted, not reversed, not a reversal.
async function gaArapSettlingVoucher(oc, bookId, voucherId) {
  const v = await oc('SELECT id, book_id, number, status, voucher_date, reversed_by_id, reversal_of_id FROM ga_vouchers WHERE id = $1', [voucherId]);
  if (!v || v.book_id !== bookId) throw gaError(404, 'GA_NOT_FOUND', "That entry isn't one of this book's.");
  if (v.status !== 'posted') throw gaError(409, 'GA_NOT_POSTED', 'Only a posted entry has money that can be allocated to bills.');
  if (v.reversed_by_id != null) throw gaError(409, 'GA_ALREADY_REVERSED', `${v.number} has been reversed, so its money is no longer in the books.`);
  if (v.reversal_of_id != null) throw gaError(409, 'GA_BAD_INPUT', 'A reversal settles nothing: its allocations are the ones it undid.');
  return v;
}

// Allocate a posted voucher's money on account to bills (design §8.2: allocations can be redone later without reversing the
// receipt). input { book_id, voucher_id, mode: 'auto' | 'pick', bills: [{ bill_id, amount_paise }] (pick) }. Never a hard block:
// a pick larger than the bill or the money is trimmed, a bill that is not the party's open one is skipped, and each is said in
// `warnings`; nothing allocated at all is an answer too. Answers { voucher_id, allocations, warnings, on_account: [{ ledger_id,
// left_paise }] }. The route asked gaRequire(…, 'enter') first.
export async function gaArapAllocate(qc, oc, input, actor) {
  const by = gaWho(actor);
  const body = input ?? {};
  const bookId = gaIdOf(body.book_id);
  if (bookId == null) throw gaBad('Say which book this is for.', 'book_id');
  const voucherId = gaIdOf(body.voucher_id);
  if (voucherId == null) throw gaBad('Say which entry the money comes from.', 'voucher_id');
  const mode = body.mode;
  if (mode !== 'auto' && mode !== 'pick') throw gaBad('An allocation is auto (the oldest bills first) or pick (the bills named).', 'mode');
  let picks = [];
  if (mode === 'pick') {
    if (!Array.isArray(body.bills) || body.bills.length === 0 || body.bills.length > GA_PICKS_MAX) {
      throw gaBad(`Pick names the bills, 1 to ${GA_PICKS_MAX} of them, each with an amount.`, 'bills');
    }
    picks = body.bills.map((b, i) => {
      const billId = b === null || typeof b !== 'object' ? null : gaIdOf(b.bill_id);
      if (billId == null) throw gaBad(`Pick ${i + 1} names no bill.`, `bills[${i}].bill_id`);
      if (!Number.isSafeInteger(b.amount_paise) || b.amount_paise <= 0 || b.amount_paise >= GA_MAX_PAISE) {
        throw gaError(400, 'GA_BAD_AMOUNT', `Pick ${i + 1}: an amount is a whole number of paise, above zero.`, { field: `bills[${i}].amount_paise` });
      }
      return { bill_id: billId, amount_paise: b.amount_paise };
    });
    if (new Set(picks.map(p => p.bill_id)).size !== picks.length) throw gaBad('Name each bill once.', 'bills');
  }

  const v = await gaArapSettlingVoucher(oc, bookId, voucherId);
  const seen = await gaArapOnAccountOf(qc, bookId, voucherId);
  if (seen.size === 0) throw gaError(409, 'GA_BAD_INPUT', `${v.number} pays or receives nothing against a party, so there is nothing to allocate.`);
  await gaArapLockParties(oc, bookId, [...seen.keys()]);
  const money = await gaArapOnAccountOf(qc, bookId, voucherId);     // again, now that nobody else can move it
  const open = await qc(
    `SELECT ${GA_BILL_COLS} FROM ga_bills WHERE book_id = $1 AND ledger_id = ANY($2::int[]) AND status = 'open' ORDER BY id FOR UPDATE`,
    [bookId, [...money.keys()]]);
  const owed = await gaArapOwed(qc, open.map(b => b.id));
  const bills = open.filter(b => money.get(b.ledger_id)?.side === b.side).map(b => ({ ...gaArapBillOut(b), outstanding_paise: owed.get(b.id) ?? 0 }));
  const warnings = [];
  const allocations = [];
  const touched = new Set();
  const give = async (bill, amountPaise, method) => {
    allocations.push(await gaArapAllocateOne(qc, oc, { bookId, billId: bill.id, voucherId, amountPaise, method }, by, 'ui'));
    bill.outstanding_paise -= amountPaise;
    money.get(bill.ledger_id).left_paise -= amountPaise;
    touched.add(bill.id);
  };

  if (mode === 'pick') {
    for (const pick of picks) {
      const bill = bills.find(b => b.id === pick.bill_id);
      if (!bill) {
        warnings.push({ kind: 'skipped', bill_id: pick.bill_id, message: `Bill ${pick.bill_id} isn't an open bill of this party, so it was left alone.` });
        continue;
      }
      const left = money.get(bill.ledger_id).left_paise;
      const result = gaArapPlanPick(left, [pick], new Map([[bill.id, bill]]));
      for (const t of result.trimmed) {
        warnings.push({ kind: 'trimmed', bill_id: bill.id, asked_paise: t.asked_paise, given_paise: t.given_paise,
          message: t.why === 'bill_owes_less' ? `${bill.bill_ref} owed less than that, so it took what it owed.`
            : `There wasn't enough money left on account for all of ${bill.bill_ref}, so it took what was left.` });
      }
      for (const s of result.skipped) {
        warnings.push({ kind: 'skipped', bill_id: s.bill_id, message: s.why === 'no_money'
          ? `Nothing was left on account for ${bill.bill_ref}.` : `${bill.bill_ref} owes nothing now.` });
      }
      for (const a of result.allocations) await give(bill, a.amount_paise, 'pick');
    }
  } else {
    for (const [ledgerId, pool] of [...money].sort((a, b) => a[0] - b[0])) {
      const mine = bills.filter(b => b.ledger_id === ledgerId);
      const result = gaArapPlanAuto(pool.left_paise, mine);
      for (const a of result.allocations) await give(mine.find(b => b.id === a.bill_id), a.amount_paise, 'auto');
    }
  }
  await gaArapRefreshBills(qc, [...touched]);
  if (!allocations.length) warnings.push({ kind: 'nothing', message: 'Nothing was allocated: there was no money on account, or no open bill to take it.' });
  return {
    voucher_id: voucherId, allocations, warnings,
    on_account: [...money].map(([ledgerId, pool]) => ({ ledger_id: ledgerId, left_paise: Math.max(pool.left_paise, 0) })),
  };
}

// The book of an allocation a route names by its id, read through the pool before the transaction, or null.
export const GA_ALLOCATION_BOOK_SQL = 'SELECT book_id FROM ga_allocations WHERE id = $1';

// Undo an allocation (a person's, with a reason): the bill owes that money again and the voucher has it on account again, to be
// allocated anew (gaArapAllocate). An allocation already undone, or one whose voucher or bill has since been reversed, is refused
// (409): a reversal has already undone it. Answers the allocation as it now stands, with the bill.
export async function gaArapUndoAllocation(qc, oc, id, actor, { reason } = {}) {
  const by = gaWho(actor);
  const allocationId = gaIdOf(id);
  if (allocationId == null) throw gaError(404, 'GA_NOT_FOUND');
  const why = gaOptionalText(reason, 'reason', GA_REASON_MAX);
  const seen = await oc(
    `SELECT a.id, a.book_id, b.ledger_id FROM ga_allocations a JOIN ga_bills b ON b.id = a.bill_id WHERE a.id = $1`, [allocationId]);
  if (!seen) throw gaError(404, 'GA_NOT_FOUND');
  await gaArapLockParties(oc, seen.book_id, [seen.ledger_id]);
  const row = await oc(`SELECT ${GA_ALLOC_COLS} FROM ga_allocations WHERE id = $1 FOR UPDATE`, [allocationId]);
  if (row.status !== 'active') throw gaError(409, 'GA_BAD_INPUT', 'This allocation has already been undone.');
  if (!why) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why the allocation is undone: it goes in the trail.');
  const bill = await oc(`SELECT ${GA_BILL_COLS} FROM ga_bills WHERE id = $1 FOR UPDATE`, [row.bill_id]);
  if (bill.status === 'cancelled') throw gaError(409, 'GA_BAD_INPUT', 'That bill has been reversed, which undid its allocations already.');
  const undone = await gaArapUndoOne(qc, oc, gaArapAllocOut(row), by, { reason: why, source: 'ui' });
  const bills = await gaArapRefreshBills(qc, [row.bill_id]);
  return { allocation: undone, bill: bills.get(row.bill_id) };
}
