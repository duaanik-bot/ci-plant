// General Accounting — Cash and banking, the instruments (master design §4 rows B2, B43, B44, B59, B60, C5): the S5 slice's second
// server file, beside ga-banking.js (accounts, books, statements, matching, reconciliation), with the same rules:
//
//   cheque books       the leaves a bank gave an account (a range of numbers, never overlapping another of its books)
//   the register       cheques issued from our books and cheques received from parties, with what became of each (issued, in hand,
//                      deposited, cancelled, bounced, stale); CLEARED is never kept here, it is read live from the cheque's voucher entry
//                      (matched to the statement, or cleared by hand). A cheque past three months from its date is flagged.
//   post-dated         a cheque dated after the day it was recorded is `pending` and holds the voucher it becomes; that voucher is made
//                      only on or after its date (gaMakePdcVoucher refuses an earlier day), so nothing is posted before it
//   printing           a cheque printed on the account's layout (CTS-2010 by default); every print is counted and audited
//   deposit slips      received cheques (and cash) paid in together, printed; the cash part drafted as a contra
//   bulk payments      posted payments of an account written to the bank's upload file (a generic layout, or the account's own), the
//                      file kept as made with its hash; a payment goes out in one live file at a time
//   payment advice     what the payee is told: amount, day, how, the bills it settled; a print, and wa.me / mailto links the person sends
//   cash counts        a float counted by denomination against the books on the day
//
// Writes take the transaction's qc / oc and the ACCOUNT's lock first (ga-banking.js gaBankLock), audit in the same transaction, and
// never post: a voucher made here is a draft, submitted by the normal path. General Accounting keeps no whole bank account number of
// anyone: a payee is the bank's beneficiary code, the IFSC and the last four digits.
import { createHash } from 'node:crypto';
import { q, one } from './db.js';
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaIdOf, gaOptionalText } from './ga-masters.js';
import { gaClientKey, gaCreateTaxedDraft, gaGroupKinds, gaIsPartyLedger } from './ga-vouchers.js';
import { plantDateStr } from './plant-calendar.js';
import {
  gaAccountIn, gaAccountOut, gaAccountRow, gaBankActor, gaBankBad, gaBankDay, gaBankLock, gaBankPaise, gaLedgerBalance, gaSaveAccountLayout,
} from './ga-banking.js';
import { GA_MAX_PAISE, gaFormatINR, gaFromPaise, gaToPaise } from '../../client/src/lib/general-accounting/money.js';
import {
  gaChequeLayoutOf, gaChequeNoText, gaChequePastValidity, gaChequeValidUntil, gaCountTotal, gaPaymentFileText, gaPaymentLayoutOf,
  gaPaymentLayoutProblem,
} from '../../client/src/lib/general-accounting/banking.js';

const sha256 = text => createHash('sha256').update(text).digest('hex');
const gaMissing = () => gaError(404, 'GA_NOT_FOUND');
const GA_REASON_MAX = 500;
const GA_LIVE_CHEQUE = ['pending', 'issued', 'received', 'deposited'];
const money = (row, cols) => {
  if (!row) return row;
  const out = { ...row };
  for (const c of cols) if (c in out) { out[`${c}_paise`] = out[c] == null ? null : gaToPaise(out[c]); delete out[c]; }
  return out;
};

// ── Cheque books ─────────────────────────────────────────────────────────────────────────────────────────────────

// An account's cheque books, newest first, each with how many leaves are used (issued, cancelled or post-dated cheques of its range)
// and the next free leaf.
export async function gaListChequeBooks(accountId) {
  const account = await gaAccountRow(q, accountId);
  if (!account) throw gaMissing();
  const books = await q(`SELECT * FROM ga_cheque_books WHERE bank_account_id = $1 ORDER BY status = 'active' DESC, first_no DESC, id DESC`, [account.id]);
  const used = await q(`SELECT cheque_no FROM ga_cheques WHERE bank_account_id = $1 AND direction = 'issued'`, [account.id]);
  const taken = new Set(used.map(r => Number(r.cheque_no)));
  return {
    account: gaAccountOut(account),
    books: books.map(b => {
      let next = null;
      let usedCount = 0;
      for (let n = b.first_no; n <= b.last_no; n += 1) {
        if (taken.has(n)) usedCount += 1; else if (next == null) next = n;
      }
      return { ...b, leaves: b.last_no - b.first_no + 1, used: usedCount, next_no: next == null ? null : gaChequeNoText(next, b.digits),
        first_text: gaChequeNoText(b.first_no, b.digits), last_text: gaChequeNoText(b.last_no, b.digits) };
    }),
  };
}

// A new cheque book for an account (body: { bank_account_id, first_no, last_no, digits, received_on, notes }): numbers as the leaves
// print them (000101) or as numbers, at most a thousand leaves, never overlapping another book of the account (409 GA_EXISTS).
export async function gaCreateChequeBook(qc, oc, input, actor) {
  const by = gaBankActor(actor);
  const b = input ?? {};
  const accountId = gaIdOf(b.bank_account_id);
  if (accountId == null) throw gaBankBad('Say which account the cheque book is for.', 'bank_account_id');
  const digits = b.digits == null || b.digits === '' ? Math.max(6, String(b.first_no ?? '').trim().length || 6) : Number(b.digits);
  if (!Number.isInteger(digits) || digits < 4 || digits > 9) throw gaBankBad('A cheque number has four to nine digits (six on a CTS-2010 leaf).', 'digits');
  const numberOf = (value, field, what) => {
    const text = String(value ?? '').trim();
    if (!/^[0-9]{1,9}$/.test(text) || text.length > digits) throw gaBankBad(`${what} is a cheque number of at most ${digits} digits.`, field);
    return Number(text);
  };
  const first = numberOf(b.first_no, 'first_no', 'The first leaf');
  const last = numberOf(b.last_no, 'last_no', 'The last leaf');
  if (last < first) throw gaBankBad('The last leaf comes after the first.', 'last_no');
  if (last - first >= 1000) throw gaBankBad('A cheque book has at most a thousand leaves.', 'last_no');
  const received = b.received_on == null || b.received_on === '' ? null : gaBankDay(b.received_on, 'received_on', 'The day it came');
  await gaBankLock(oc, accountId);
  const account = await gaAccountIn(qc, accountId, gaIdOf(b.book_id) ?? null, { kinds: ['bank'] });
  const overlap = await oc(`SELECT id, first_no, last_no, digits FROM ga_cheque_books WHERE bank_account_id = $1 AND first_no <= $3 AND last_no >= $2 LIMIT 1`,
    [account.id, first, last]);
  if (overlap) {
    throw gaError(409, 'GA_EXISTS', `Those leaves overlap the cheque book ${gaChequeNoText(overlap.first_no, overlap.digits)}–${gaChequeNoText(overlap.last_no, overlap.digits)} of this account.`);
  }
  const made = await oc(
    `INSERT INTO ga_cheque_books (book_id, bank_account_id, first_no, last_no, digits, received_on, notes, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [account.book_id, account.id, first, last, digits, received, gaOptionalText(b.notes, 'notes', 2000), by.id, by.name]);
  await gaAudit(qc, { bookId: account.book_id, entity: 'cheque_book', entityId: made.id, action: 'create', userId: by.id, userName: by.name, after: made });
  return made;
}

// Close a cheque book (body: { reason }): no more leaves are taken from it. Its used leaves stay in the register.
export async function gaCloseChequeBook(qc, oc, id, { reason } = {}, actor) {
  const by = gaBankActor(actor);
  const bookRowId = gaIdOf(id);
  if (bookRowId == null) throw gaMissing();
  const seen = await oc('SELECT bank_account_id FROM ga_cheque_books WHERE id = $1', [bookRowId]);
  if (!seen) throw gaMissing();
  await gaBankLock(oc, seen.bank_account_id);
  const before = await oc('SELECT * FROM ga_cheque_books WHERE id = $1 FOR UPDATE', [bookRowId]);
  if (before.status === 'closed') throw gaBankBad('That cheque book is closed already.');
  const why = gaOptionalText(reason, 'reason', GA_REASON_MAX) ?? 'Used up';
  const after = await oc(`UPDATE ga_cheque_books SET status = 'closed', closed_by_id = $2, closed_by = $3, closed_at = now(), close_reason = $4 WHERE id = $1 RETURNING *`,
    [bookRowId, by.id, by.name, why]);
  await gaAudit(qc, { bookId: before.book_id, entity: 'cheque_book', entityId: bookRowId, action: 'close', userId: by.id, userName: by.name, reason: why, before, after });
  return after;
}

// ── The register ─────────────────────────────────────────────────────────────────────────────────────────────────

const GA_CHEQUE_SELECT = `
  SELECT c.*, l.name AS account_name, a.account_last4, a.bank_name, pl.name AS party_ledger_name,
         v.number AS voucher_number, v.status AS voucher_status, v.voucher_type, v.voucher_date, v.reversed_by_id AS voucher_reversed_by_id,
         s.slip_on, s.status AS slip_status,
         ck.first_no AS book_first_no, ck.last_no AS book_last_no, ck.digits AS book_digits,
         (SELECT MAX(bl.txn_date) FROM ga_voucher_lines vl
            JOIN ga_bank_matches m ON m.voucher_id = vl.voucher_id AND m.line_no = vl.line_no AND m.status = 'active'
            JOIN ga_bank_lines bl ON bl.id = m.bank_line_id
           WHERE vl.voucher_id = c.voucher_id AND vl.ledger_id = a.ledger_id) AS matched_on,
         (SELECT MAX(cl.bank_on) FROM ga_voucher_lines vl
            JOIN ga_bank_clearances cl ON cl.voucher_id = vl.voucher_id AND cl.line_no = vl.line_no AND cl.status = 'active'
           WHERE vl.voucher_id = c.voucher_id AND vl.ledger_id = a.ledger_id) AS cleared_by_hand_on
    FROM ga_cheques c
    JOIN ga_bank_accounts a ON a.id = c.bank_account_id
    JOIN ga_ledgers l ON l.id = a.ledger_id
    LEFT JOIN ga_ledgers pl ON pl.id = c.party_ledger_id
    LEFT JOIN ga_vouchers v ON v.id = c.voucher_id
    LEFT JOIN ga_deposit_slips s ON s.id = c.deposit_slip_id
    LEFT JOIN ga_cheque_books ck ON ck.id = c.cheque_book_id`;

// A register row as the API says it: money in paise, and what is read live — cleared (its voucher's entry on the account passed by
// the bank), the day it cleared, past validity, and whether a post-dated one is due.
function gaChequeOut(r, today = plantDateStr()) {
  const { client_key, voucher_spec, ...rest } = r;
  const clearedOn = r.matched_on ?? r.cleared_by_hand_on ?? null;
  const out = money({ ...rest, voucher_spec: voucher_spec ?? null }, ['amount']);
  out.cleared = clearedOn != null && GA_LIVE_CHEQUE.includes(r.status);
  out.cleared_on = clearedOn;
  out.shown_status = out.cleared ? 'cleared' : r.status;
  out.valid_until = gaChequeValidUntil(r.dated_on);
  out.past_validity = gaChequePastValidity({ ...out, cleared: out.cleared }, today);
  out.due = r.status === 'pending' && r.dated_on <= today;
  return out;
}

// The book's cheques, newest first, narrowed by account, direction (issued / received), status (any of the stored ones, or 'cleared'
// or 'pdc' for the post-dated still waiting) and the cheque dates from / to.
export async function gaListCheques(bookId, { account = null, direction = null, status = null, from = null, to = null } = {}) {
  const where = ['c.book_id = $1'];
  const args = [bookId];
  const arg = v => { args.push(v); return `$${args.length}`; };
  if (account != null && account !== '') {
    const id = gaIdOf(account);
    if (id == null) throw gaBankBad('account is an account id.', 'account');
    where.push(`c.bank_account_id = ${arg(id)}`);
  }
  if (direction) {
    if (!['issued', 'received'].includes(direction)) throw gaBankBad('direction is issued or received.', 'direction');
    where.push(`c.direction = ${arg(direction)}`);
  }
  if (from) where.push(`c.dated_on >= ${arg(gaBankDay(from, 'from', 'The start of the period'))}`);
  if (to) where.push(`c.dated_on <= ${arg(gaBankDay(to, 'to', 'The end of the period'))}`);
  if (status === 'pdc') where.push("c.status = 'pending'");
  else if (status && status !== 'cleared') {
    if (!['pending', 'issued', 'received', 'deposited', 'cancelled', 'bounced', 'stale'].includes(status)) throw gaBankBad('That is no status of a cheque.', 'status');
    where.push(`c.status = ${arg(status)}`);
  }
  const rows = await q(`${GA_CHEQUE_SELECT} WHERE ${where.join(' AND ')} ORDER BY c.dated_on DESC, c.id DESC LIMIT 2000`, args);
  const today = plantDateStr();
  const out = rows.map(r => gaChequeOut(r, today));
  const shown = status === 'cleared' ? out.filter(c => c.cleared) : status && status !== 'pdc' ? out.filter(c => !c.cleared) : out;
  // as_on: the plant's own day, which decides what is due (a voucher is never made before its cheque's day, whatever day the screen is on).
  return {
    as_on: today,
    cheques: shown,
    due: out.filter(c => c.due),
    upcoming: out.filter(c => c.status === 'pending' && !c.due),
    past_validity: out.filter(c => c.past_validity),
  };
}

// One cheque.
export async function gaChequeView(id, run = q) {
  const chequeId = gaIdOf(id);
  if (chequeId == null) throw gaMissing();
  const row = (await run(`${GA_CHEQUE_SELECT} WHERE c.id = $1`, [chequeId]))[0];
  if (!row) throw gaMissing();
  return gaChequeOut(row);
}

// The voucher a cheque is written for, checked against it: in the book, live (not discarded, not reversed), and moving money on the
// account the right way (a payment out of it for an issued cheque, a receipt into it for a received one). Its amount on the account and
// its party come with it.
async function gaChequeVoucher(qc, account, voucherId, direction) {
  const v = await qc(
    `SELECT v.id, v.number, v.status, v.voucher_type, v.voucher_date, v.party_ledger_id, v.reversed_by_id, v.book_id,
            (SELECT COALESCE(SUM(vl.credit), 0) FROM ga_voucher_lines vl WHERE vl.voucher_id = v.id AND vl.ledger_id = $2) AS out_amount,
            (SELECT COALESCE(SUM(vl.debit), 0) FROM ga_voucher_lines vl WHERE vl.voucher_id = v.id AND vl.ledger_id = $2) AS in_amount
       FROM ga_vouchers v WHERE v.id = $1`, [voucherId, account.ledger_id]);
  const row = v[0];
  if (!row || row.book_id !== account.book_id) throw gaError(409, 'GA_WRONG_BOOK', "That voucher isn't one of this book's.", { field: 'voucher_id' });
  if (row.status === 'discarded' || row.reversed_by_id != null) throw gaBankBad(`${row.number ?? 'That voucher'} is ${row.status === 'discarded' ? 'discarded' : 'reversed'}: no cheque is written for it.`, 'voucher_id');
  const amount = gaToPaise(direction === 'issued' ? row.out_amount : row.in_amount);
  if (amount <= 0) {
    throw gaBankBad(direction === 'issued'
      ? `${row.number ?? 'That voucher'} pays nothing out of ${account.ledger_name}: an issued cheque goes with a payment from this account.`
      : `${row.number ?? 'That voucher'} brings nothing into ${account.ledger_name}: a received cheque goes with a receipt into this account.`, 'voucher_id');
  }
  let partyId = row.party_ledger_id;
  if (partyId == null) {
    const kinds = await gaGroupKinds(qc, account.book_id);
    const lines = await qc(`SELECT l.id, l.name, l.group_id, l.party_type FROM ga_voucher_lines vl JOIN ga_ledgers l ON l.id = vl.ledger_id
                             WHERE vl.voucher_id = $1 AND l.id <> $2 ORDER BY vl.line_no`, [row.id, account.ledger_id]);
    partyId = lines.find(l => gaIsPartyLedger(l, kinds))?.id ?? lines[0]?.id ?? null;
  }
  const party = partyId == null ? null : (await qc('SELECT id, name FROM ga_ledgers WHERE id = $1', [partyId]))[0];
  return { voucher: row, amount, party };
}

// The next free leaf of an account (of the given book, or of its active books, oldest first), or null.
async function gaNextLeaf(qc, account, chequeBookId = null) {
  const books = await qc(`SELECT * FROM ga_cheque_books WHERE bank_account_id = $1 AND status = 'active' ${chequeBookId ? 'AND id = $2' : ''}
                           ORDER BY first_no, id`, chequeBookId ? [account.id, chequeBookId] : [account.id]);
  const used = new Set((await qc(`SELECT cheque_no FROM ga_cheques WHERE bank_account_id = $1 AND direction = 'issued'`, [account.id])).map(r => Number(r.cheque_no)));
  for (const b of books) for (let n = b.first_no; n <= b.last_no; n += 1) if (!used.has(n)) return { book: b, no: gaChequeNoText(n, b.digits) };
  return null;
}

// Record a cheque in the register (body: { bank_account_id, direction, voucher_id, cheque_no, cheque_book_id, dated_on, amount_paise,
// party_ledger_id, party_name, drawn_on, post_dated, narration, client_key }):
//   issued    drawn on the account for a payment voucher of it (its amount and payee are the voucher's); the leaf is the one given, or the
//             next free leaf of its books. A leaf is used once (409 GA_EXISTS). Without a voucher it is a POST-DATED cheque only
//             (`post_dated`, or dated after today): it holds the payment it becomes (party_ledger_id and amount_paise needed).
//   received  a party's cheque for a receipt into the account (its amount and party are the receipt's), or, post-dated, the receipt it
//             becomes. `drawn_on` is the drawer's bank and branch.
// A cheque dated after its voucher, or a leaf from no cheque book of the account, is warned about. One audit row.
export async function gaRecordCheque(qc, oc, input, actor) {
  const by = gaBankActor(actor);
  const b = input ?? {};
  const accountId = gaIdOf(b.bank_account_id);
  if (accountId == null) throw gaBankBad('Say which account the cheque is drawn on, or paid into.', 'bank_account_id');
  const direction = b.direction;
  if (!['issued', 'received'].includes(direction)) throw gaBankBad('A cheque is issued by us or received from a party.', 'direction');
  const key = gaClientKey(b.client_key);
  await gaBankLock(oc, accountId);
  if (key) {
    const again = await oc('SELECT id, created_by_id FROM ga_cheques WHERE client_key = $1::uuid', [key]);
    if (again) {
      if (again.created_by_id !== by.id) throw gaError(409, 'GA_DUPLICATE_KEY');
      return { cheque: await gaChequeView(again.id, qc), existing: true, warnings: [] };
    }
  }
  const account = await gaAccountIn(qc, accountId, gaIdOf(b.book_id) ?? null, { kinds: ['bank'] });
  const today = plantDateStr();
  const warnings = [];
  const voucherId = b.voucher_id == null || b.voucher_id === '' ? null : gaIdOf(b.voucher_id);
  if (b.voucher_id != null && b.voucher_id !== '' && voucherId == null) throw gaBankBad("That isn't a voucher id.", 'voucher_id');
  let amount;
  let party = null;
  let datedOn;
  let spec = null;
  let postDated;
  if (voucherId != null) {
    const found = await gaChequeVoucher(qc, account, voucherId, direction);
    amount = found.amount;
    party = found.party;
    datedOn = b.dated_on == null || b.dated_on === '' ? found.voucher.voucher_date : gaBankDay(b.dated_on, 'dated_on', "The cheque's date");
    if (datedOn > found.voucher.voucher_date) warnings.push({ kind: 'dated_after_voucher', message: `The cheque is dated ${datedOn}, after its voucher (${found.voucher.voucher_date}).` });
    postDated = b.post_dated === true || datedOn > today;
    if (b.amount_paise != null && b.amount_paise !== amount) {
      throw gaBankBad(`The voucher moves ${gaFormatINR(amount)} on ${account.ledger_name}: the cheque is for that.`, 'amount_paise');
    }
  } else {
    datedOn = gaBankDay(b.dated_on, 'dated_on', "The cheque's date");
    postDated = b.post_dated === true || datedOn > today;
    if (!postDated) {
      throw gaBankBad(direction === 'issued'
        ? 'An issued cheque goes with its payment voucher: pick it. A cheque dated in the future is recorded as post-dated, with the payment it becomes.'
        : 'A received cheque goes with its receipt voucher: pick it. A cheque dated in the future is recorded as post-dated, with the receipt it becomes.', 'voucher_id');
    }
    amount = gaBankPaise(b.amount_paise, 'amount_paise', "The cheque's amount");
    const partyId = gaIdOf(b.party_ledger_id);
    if (partyId == null) throw gaBankBad(`Pick the party the ${direction === 'issued' ? 'payment goes to' : 'receipt is from'}.`, 'party_ledger_id');
    const ledger = await oc('SELECT id, name, active, manual_entry, book_id FROM ga_ledgers WHERE id = $1', [partyId]);
    if (!ledger || ledger.book_id !== account.book_id) throw gaError(409, 'GA_WRONG_BOOK', "That ledger isn't one of this book's ledgers.", { field: 'party_ledger_id' });
    if (!ledger.active || !ledger.manual_entry) throw gaBankBad(`${ledger.name} takes no new entries.`, 'party_ledger_id');
    party = ledger;
    spec = { voucher_type: direction === 'issued' ? 'payment' : 'receipt', party_ledger_id: ledger.id,
      narration: gaOptionalText(b.narration, 'narration', 2000) };
  }
  let chequeNo;
  let chequeBookId = null;
  if (direction === 'issued') {
    const wantedBook = b.cheque_book_id == null || b.cheque_book_id === '' ? null : gaIdOf(b.cheque_book_id);
    if (b.cheque_no == null || String(b.cheque_no).trim() === '') {
      const next = await gaNextLeaf(qc, account, wantedBook);
      if (!next) throw gaBankBad(`${account.ledger_name} has no free leaf in its cheque books: add a cheque book, or type the number.`, 'cheque_no');
      chequeNo = next.no;
      chequeBookId = next.book.id;
    } else {
      // A leaf typed as its book prints it (000101) or as a plain number (101): read against the account's cheque books.
      const typed = String(b.cheque_no).trim();
      if (!/^[0-9]{1,10}$/.test(typed)) throw gaBankBad('A cheque number is digits only.', 'cheque_no');
      const n = Number(typed);
      const owner = await oc('SELECT id, status, digits FROM ga_cheque_books WHERE bank_account_id = $1 AND first_no <= $2 AND last_no >= $2 LIMIT 1', [account.id, n]);
      if (owner) {
        chequeBookId = owner.id;
        chequeNo = gaChequeNoText(n, owner.digits);
        if (owner.status === 'closed') warnings.push({ kind: 'closed_book', message: 'That leaf is from a closed cheque book.' });
      } else {
        if (typed.length < 4) throw gaBankBad('A cheque number is four to ten digits, or a leaf of one of the account\'s cheque books.', 'cheque_no');
        chequeNo = typed;
        warnings.push({ kind: 'no_book', message: 'That leaf is from no cheque book recorded for this account.' });
      }
    }
    const used = await oc(`SELECT id, status, party_name FROM ga_cheques WHERE bank_account_id = $1 AND direction = 'issued' AND cheque_no = $2`, [account.id, chequeNo]);
    if (used) throw gaError(409, 'GA_EXISTS', `Cheque ${chequeNo} of ${account.ledger_name} is used already (${used.status}${used.party_name ? `, ${used.party_name}` : ''}).`, { field: 'cheque_no' });
  } else {
    chequeNo = String(b.cheque_no ?? '').trim();
    if (!/^[0-9]{4,10}$/.test(chequeNo)) throw gaBankBad('A cheque number is four to ten digits.', 'cheque_no');
  }
  if (voucherId != null) {
    const live = await oc(`SELECT id, cheque_no FROM ga_cheques WHERE voucher_id = $1 AND status = ANY($2::text[])`, [voucherId, GA_LIVE_CHEQUE]);
    if (live) throw gaError(409, 'GA_EXISTS', `That voucher has cheque ${live.cheque_no} already: cancel it first to write another.`, { field: 'voucher_id' });
  }
  const status = voucherId == null ? 'pending' : direction === 'issued' ? 'issued' : 'received';
  const made = await oc(
    `INSERT INTO ga_cheques (book_id, bank_account_id, cheque_book_id, direction, cheque_no, dated_on, amount, party_name, party_ledger_id, drawn_on,
                             voucher_id, voucher_spec, status, post_dated, status_on, client_key, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7::numeric, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16::uuid, $17, $18) RETURNING id`,
    [account.book_id, account.id, chequeBookId, direction, chequeNo, datedOn, gaFromPaise(amount),
      gaOptionalText(b.party_name, 'party_name', 200) ?? party?.name ?? null, party?.id ?? null,
      direction === 'received' ? gaOptionalText(b.drawn_on, 'drawn_on', 200) : null,
      voucherId, spec == null ? null : JSON.stringify(spec), status, postDated, today, key, by.id, by.name]);
  const cheque = await gaChequeView(made.id, qc);
  await gaAudit(qc, { bookId: account.book_id, entity: 'cheque', entityId: made.id, action: 'create', userId: by.id, userName: by.name, after: cheque });
  return { cheque, existing: false, warnings };
}

// A spoilt leaf, cancelled before it was written (body: { bank_account_id, cheque_no, reason }): the number is used up, with nothing on it.
export async function gaSpoilLeaf(qc, oc, input, actor) {
  const by = gaBankActor(actor);
  const b = input ?? {};
  const accountId = gaIdOf(b.bank_account_id);
  if (accountId == null) throw gaBankBad('Say which account the leaf is of.', 'bank_account_id');
  const why = gaOptionalText(b.reason, 'reason', GA_REASON_MAX);
  if (!why) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why the leaf is cancelled (spoilt while writing, lost…).');
  await gaBankLock(oc, accountId);
  const account = await gaAccountIn(qc, accountId, gaIdOf(b.book_id) ?? null, { kinds: ['bank'] });
  const text = String(b.cheque_no ?? '').trim();
  if (!/^[0-9]{1,10}$/.test(text)) throw gaBankBad('Give the leaf number.', 'cheque_no');
  const owner = await oc('SELECT id, digits FROM ga_cheque_books WHERE bank_account_id = $1 AND first_no <= $2 AND last_no >= $2 LIMIT 1', [account.id, Number(text)]);
  const no = owner ? gaChequeNoText(Number(text), owner.digits) : text.padStart(6, '0');
  const used = await oc(`SELECT id FROM ga_cheques WHERE bank_account_id = $1 AND direction = 'issued' AND cheque_no = $2`, [account.id, no]);
  if (used) throw gaError(409, 'GA_EXISTS', `Leaf ${no} is in the register already: cancel that cheque instead.`, { field: 'cheque_no' });
  const today = plantDateStr();
  const made = await oc(
    `INSERT INTO ga_cheques (book_id, bank_account_id, cheque_book_id, direction, cheque_no, dated_on, amount, status, status_on, status_reason, created_by_id, created_by)
     VALUES ($1, $2, $3, 'issued', $4, $5, 0, 'cancelled', $5, $6, $7, $8) RETURNING id`,
    [account.book_id, account.id, owner?.id ?? null, no, today, why, by.id, by.name]);
  const cheque = await gaChequeView(made.id, qc);
  await gaAudit(qc, { bookId: account.book_id, entity: 'cheque', entityId: made.id, action: 'spoil', userId: by.id, userName: by.name, reason: why, after: cheque });
  return { cheque };
}

// What a cheque may become (Alt+S, the register's "alter the status"), from what it is: [status, needs a reason].
const GA_CHEQUE_MOVES = Object.freeze({
  pending: { cancelled: true, bounced: true },
  issued: { cancelled: true, stale: true },
  received: { cancelled: true, bounced: true, stale: true },
  deposited: { bounced: true, stale: true },
});

// Change a cheque's status (body: { status, reason, on }): cancel it, mark it bounced (returned unpaid) or stale. A reason is always
// asked. The voucher it went with is NOT reversed here (a posted entry is reversed by the normal reversal, which the answer points
// to); a slip it was on is not changed. One audit row.
export async function gaSetChequeStatus(qc, oc, id, { status, reason, on } = {}, actor) {
  const by = gaBankActor(actor);
  const chequeId = gaIdOf(id);
  if (chequeId == null) throw gaMissing();
  const seen = await oc('SELECT bank_account_id FROM ga_cheques WHERE id = $1', [chequeId]);
  if (!seen) throw gaMissing();
  await gaBankLock(oc, seen.bank_account_id);
  const before = await oc('SELECT * FROM ga_cheques WHERE id = $1 FOR UPDATE', [chequeId]);
  const moves = GA_CHEQUE_MOVES[before.status];
  if (!moves) throw gaBankBad(`A ${before.status} cheque does not change again.`, 'status');
  if (!Object.hasOwn(moves, status)) throw gaBankBad(`A ${before.status} cheque can be marked ${Object.keys(moves).join(' or ')}.`, 'status');
  const why = gaOptionalText(reason, 'reason', GA_REASON_MAX);
  if (!why) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why: it stays in the register.');
  const day = on == null || on === '' ? plantDateStr() : gaBankDay(on, 'on', 'The day');
  await oc(`UPDATE ga_cheques SET status = $2, status_on = $3, status_reason = $4, updated_by_id = $5, updated_by = $6, updated_at = now() WHERE id = $1`,
    [chequeId, status, day, why, by.id, by.name]);
  const after = await gaChequeView(chequeId, qc);
  await gaAudit(qc, { bookId: before.book_id, entity: 'cheque', entityId: chequeId, action: 'status', userId: by.id, userName: by.name, reason: why,
    before: { status: before.status }, after: { status, on: day } });
  const warnings = [];
  if (before.voucher_id && ['cancelled', 'bounced', 'stale'].includes(status) && ['posted', 'submitted'].includes(after.voucher_status)) {
    warnings.push({ kind: 'reverse_voucher', voucher_id: before.voucher_id,
      message: `${after.voucher_number ?? 'Its voucher'} is still in the books: reverse it (Vouchers), so the money the cheque would have moved comes out again.` });
  }
  return { cheque: after, warnings };
}

// A cheque printed (body: none): counted, and audited, so a second print of one leaf is seen. Only a cheque of ours that is written
// (issued, or post-dated and waiting).
export async function gaChequePrinted(qc, oc, id, actor) {
  const by = gaBankActor(actor);
  const chequeId = gaIdOf(id);
  if (chequeId == null) throw gaMissing();
  const seen = await oc('SELECT bank_account_id FROM ga_cheques WHERE id = $1', [chequeId]);
  if (!seen) throw gaMissing();
  await gaBankLock(oc, seen.bank_account_id);
  const c = await oc('SELECT * FROM ga_cheques WHERE id = $1 FOR UPDATE', [chequeId]);
  if (c.direction !== 'issued' || !['issued', 'pending'].includes(c.status)) throw gaBankBad('Only a cheque of ours, written and not cancelled, is printed.');
  await oc('UPDATE ga_cheques SET printed_count = printed_count + 1, last_printed_at = now(), last_printed_by = $2 WHERE id = $1', [chequeId, by.name]);
  await gaAudit(qc, { bookId: c.book_id, entity: 'cheque', entityId: chequeId, action: 'print', userId: by.id, userName: by.name,
    after: { cheque_no: c.cheque_no, printed: c.printed_count + 1 } });
  return { cheque: await gaChequeView(chequeId, qc) };
}

// The voucher of a post-dated cheque whose day has come (body: { client_key }): a DRAFT receipt into the account (or payment out of
// it), the party settled Auto when it posts, dated the cheque's own day. Refused before that day (409 GA_BAD_DATE): a post-dated cheque
// is never in the books before its date. The cheque then stands as received (or issued) with its voucher. Idempotent by the cheque
// (the voucher's source is the cheque) and by the save key.
export async function gaMakePdcVoucher(qc, oc, id, { client_key } = {}, actor) {
  const by = gaBankActor(actor);
  const chequeId = gaIdOf(id);
  if (chequeId == null) throw gaMissing();
  const seen = await oc('SELECT bank_account_id FROM ga_cheques WHERE id = $1', [chequeId]);
  if (!seen) throw gaMissing();
  await gaBankLock(oc, seen.bank_account_id);
  const c = await oc('SELECT * FROM ga_cheques WHERE id = $1 FOR UPDATE', [chequeId]);
  if (c.status !== 'pending') throw gaBankBad('Only a post-dated cheque that is still waiting makes its voucher.');
  const today = plantDateStr();
  if (c.dated_on > today) {
    throw gaError(409, 'GA_BAD_DATE', `This cheque is dated ${c.dated_on}: its voucher is made on or after that day, never before (today is ${today}).`);
  }
  const account = await gaAccountRow(qc, c.bank_account_id);
  const spec = c.voucher_spec ?? {};
  const partyId = gaIdOf(spec.party_ledger_id ?? c.party_ledger_id);
  if (partyId == null) throw gaBankBad('The cheque names no party ledger to make its voucher with.');
  const amount = gaToPaise(c.amount);
  const into = c.direction === 'received';
  const voucher = await gaCreateTaxedDraft(qc, oc, {
    book_id: c.book_id, voucher_type: into ? 'receipt' : 'payment', voucher_date: c.dated_on,
    narration: spec.narration ?? `Post-dated cheque ${c.cheque_no}${c.party_name ? ` — ${c.party_name}` : ''}`,
    reference: `CHEQUE ${c.cheque_no} of ${c.dated_on}`,
    party_ledger_id: partyId, allocation_plan: { mode: 'auto' },
    lines: into
      ? [{ ledger_id: account.ledger_id, debit_paise: amount, credit_paise: 0 }, { ledger_id: partyId, debit_paise: 0, credit_paise: amount }]
      : [{ ledger_id: partyId, debit_paise: amount, credit_paise: 0 }, { ledger_id: account.ledger_id, debit_paise: 0, credit_paise: amount }],
    source_type: 'pdc', source_id: c.id, client_key,
  }, by);
  await oc(`UPDATE ga_cheques SET voucher_id = $2, status = $3, status_on = $4, updated_by_id = $5, updated_by = $6, updated_at = now() WHERE id = $1`,
    [chequeId, voucher.id, into ? 'received' : 'issued', today, by.id, by.name]);
  await gaAudit(qc, { bookId: c.book_id, entity: 'cheque', entityId: chequeId, action: 'make_voucher', userId: by.id, userName: by.name,
    before: { status: 'pending' }, after: { status: into ? 'received' : 'issued', voucher_id: voucher.id } });
  return { cheque: await gaChequeView(chequeId, qc), voucher, warnings: voucher.warnings ?? [] };
}

// An account's cheque print layout, checked and kept (null puts the CTS-2010 default back).
export async function gaSaveChequeLayout(qc, oc, accountId, layout, actor) {
  return gaSaveAccountLayout(qc, oc, accountId, 'cheque', layout == null ? null : gaChequeLayoutOf(layout), actor);
}

// ── Deposit slips ────────────────────────────────────────────────────────────────────────────────────────────────

const GA_SLIP_SELECT = `
  SELECT s.*, l.name AS account_name, a.account_last4, a.bank_name, a.branch,
         (SELECT COUNT(*)::int FROM ga_cheques c WHERE c.deposit_slip_id = s.id) AS cheque_count,
         (SELECT COALESCE(SUM(c.amount), 0) FROM ga_cheques c WHERE c.deposit_slip_id = s.id) AS cheque_total,
         cv.number AS contra_number, cv.status AS contra_status, cl.name AS cash_ledger_name
    FROM ga_deposit_slips s
    JOIN ga_bank_accounts a ON a.id = s.bank_account_id JOIN ga_ledgers l ON l.id = a.ledger_id
    LEFT JOIN ga_vouchers cv ON cv.id = s.contra_voucher_id
    LEFT JOIN ga_ledgers cl ON cl.id = s.cash_ledger_id`;
const gaSlipOut = r => {
  const out = money(r, ['cash_amount', 'cheque_total']);
  const { client_key, ...rest } = out;
  return { ...rest, total_paise: (out.cash_amount_paise ?? 0) + (out.cheque_total_paise ?? 0) };
};

// An account's slips, newest first; and the received cheques in hand for it, which a new slip can take.
export async function gaListSlips(accountId) {
  const account = await gaAccountRow(q, accountId);
  if (!account) throw gaMissing();
  const slips = await q(`${GA_SLIP_SELECT} WHERE s.bank_account_id = $1 ORDER BY s.slip_on DESC, s.id DESC LIMIT 500`, [account.id]);
  const inHand = await q(`${GA_CHEQUE_SELECT} WHERE c.bank_account_id = $1 AND c.direction = 'received' AND c.status = 'received' AND c.deposit_slip_id IS NULL
                           ORDER BY c.dated_on, c.id`, [account.id]);
  return { account: gaAccountOut(account), slips: slips.map(gaSlipOut), in_hand: inHand.map(r => gaChequeOut(r)) };
}

// One slip with its cheques, for its screen and its print (the book's name and address on top).
export async function gaSlipView(id, run = q) {
  const slipId = gaIdOf(id);
  if (slipId == null) throw gaMissing();
  const s = (await run(`${GA_SLIP_SELECT} WHERE s.id = $1`, [slipId]))[0];
  if (!s) throw gaMissing();
  const cheques = await run(`${GA_CHEQUE_SELECT} WHERE c.deposit_slip_id = $1 ORDER BY c.id`, [slipId]);
  const book = (await run(`SELECT b.name, be.address, be.city, be.state, be.gstin FROM ga_books b LEFT JOIN billing_entities be ON be.id = b.billing_entity_id
                             WHERE b.id = $1`, [s.book_id]))[0];
  return { slip: gaSlipOut(s), cheques: cheques.map(r => gaChequeOut(r)), letterhead: book ?? null };
}

// A deposit slip (body: { bank_account_id, slip_on, slip_ref, cheque_ids, cash_paise, cash_notes, notes, client_key }): received cheques
// in hand for this account (each on one slip at most), and any cash, counted by note when the notes are given (they must add up to the
// cash). It is a draft until it is marked deposited.
export async function gaCreateSlip(qc, oc, input, actor) {
  const by = gaBankActor(actor);
  const b = input ?? {};
  const accountId = gaIdOf(b.bank_account_id);
  if (accountId == null) throw gaBankBad('Say which account the slip pays into.', 'bank_account_id');
  const key = gaClientKey(b.client_key);
  await gaBankLock(oc, accountId);
  if (key) {
    const again = await oc('SELECT id, created_by_id FROM ga_deposit_slips WHERE client_key = $1::uuid', [key]);
    if (again) {
      if (again.created_by_id !== by.id) throw gaError(409, 'GA_DUPLICATE_KEY');
      return { ...(await gaSlipView(again.id, qc)), existing: true };
    }
  }
  const account = await gaAccountIn(qc, accountId, gaIdOf(b.book_id) ?? null, { kinds: ['bank'] });
  const day = gaBankDay(b.slip_on, 'slip_on', 'The day of the slip', plantDateStr());
  const ids = b.cheque_ids == null ? [] : b.cheque_ids;
  if (!Array.isArray(ids) || ids.length > 200) throw gaBankBad('The cheques are a list of at most 200 cheque ids.', 'cheque_ids');
  const chequeIds = [...new Set(ids.map(gaIdOf))];
  if (chequeIds.some(c => c == null)) throw gaBankBad('The cheques are a list of cheque ids.', 'cheque_ids');
  let cash = b.cash_paise == null || b.cash_paise === '' ? 0 : gaBankPaise(b.cash_paise, 'cash_paise', 'The cash', { zero: true });
  let notes = null;
  if (b.cash_notes != null) {
    if (typeof b.cash_notes !== 'object' || Array.isArray(b.cash_notes)) throw gaBankBad('The notes are an object of denomination to count.', 'cash_notes');
    let counted;
    try { counted = gaCountTotal(b.cash_notes); } catch (e) { throw gaBankBad(e.message, 'cash_notes'); }
    if (b.cash_paise == null) cash = counted;
    else if (counted !== cash) throw gaBankBad(`The notes add up to ${gaFormatINR(counted)}, and the cash is ${gaFormatINR(cash)}.`, 'cash_notes');
    notes = b.cash_notes;
  }
  if (!chequeIds.length && cash === 0) throw gaBankBad('A slip pays in at least one cheque, or some cash.', 'cheque_ids');
  const cheques = chequeIds.length ? await qc(`SELECT id, cheque_no, direction, status, deposit_slip_id, bank_account_id FROM ga_cheques
                                               WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE`, [chequeIds]) : [];
  for (const id of chequeIds) {
    const c = cheques.find(x => x.id === id);
    if (!c || c.bank_account_id !== account.id) throw gaError(409, 'GA_WRONG_BOOK', `A cheque picked isn't one received for ${account.ledger_name}.`, { field: 'cheque_ids' });
    if (c.direction !== 'received' || c.status !== 'received' || c.deposit_slip_id != null) {
      throw gaBankBad(`Cheque ${c.cheque_no} is not a received cheque in hand: it is ${c.deposit_slip_id ? 'on a slip already' : c.status}.`, 'cheque_ids');
    }
  }
  const made = await oc(
    `INSERT INTO ga_deposit_slips (book_id, bank_account_id, slip_on, slip_ref, cash_amount, cash_notes, notes, client_key, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5::numeric, $6::jsonb, $7, $8::uuid, $9, $10) RETURNING id`,
    [account.book_id, account.id, day, gaOptionalText(b.slip_ref, 'slip_ref', 60), gaFromPaise(cash), notes == null ? null : JSON.stringify(notes),
      gaOptionalText(b.notes, 'notes', 2000), key, by.id, by.name]);
  if (chequeIds.length) await qc('UPDATE ga_cheques SET deposit_slip_id = $2, updated_by_id = $3, updated_by = $4, updated_at = now() WHERE id = ANY($1::int[])', [chequeIds, made.id, by.id, by.name]);
  const view = await gaSlipView(made.id, qc);
  await gaAudit(qc, { bookId: account.book_id, entity: 'deposit_slip', entityId: made.id, action: 'create', userId: by.id, userName: by.name,
    after: { ...view.slip, cheque_ids: chequeIds } });
  return { ...view, existing: false };
}

// A slip taken to the bank: deposited, and its cheques with it.
export async function gaDepositSlip(qc, oc, id, actor) {
  const by = gaBankActor(actor);
  const slipId = gaIdOf(id);
  if (slipId == null) throw gaMissing();
  const seen = await oc('SELECT bank_account_id FROM ga_deposit_slips WHERE id = $1', [slipId]);
  if (!seen) throw gaMissing();
  await gaBankLock(oc, seen.bank_account_id);
  const s = await oc('SELECT * FROM ga_deposit_slips WHERE id = $1 FOR UPDATE', [slipId]);
  if (s.status !== 'draft') throw gaBankBad(`That slip is ${s.status} already.`);
  await oc(`UPDATE ga_deposit_slips SET status = 'deposited', deposited_by_id = $2, deposited_by = $3, deposited_at = now() WHERE id = $1`, [slipId, by.id, by.name]);
  const moved = await qc(`UPDATE ga_cheques SET status = 'deposited', status_on = $2, updated_by_id = $3, updated_by = $4, updated_at = now()
                           WHERE deposit_slip_id = $1 AND status = 'received' RETURNING id`, [slipId, s.slip_on, by.id, by.name]);
  await gaAudit(qc, { bookId: s.book_id, entity: 'deposit_slip', entityId: slipId, action: 'deposit', userId: by.id, userName: by.name,
    before: { status: 'draft' }, after: { status: 'deposited', cheques: moved.map(m => m.id) } });
  return gaSlipView(slipId, qc);
}

// A draft slip cancelled (body: { reason }): its cheques are in hand again.
export async function gaCancelSlip(qc, oc, id, { reason } = {}, actor) {
  const by = gaBankActor(actor);
  const slipId = gaIdOf(id);
  if (slipId == null) throw gaMissing();
  const seen = await oc('SELECT bank_account_id FROM ga_deposit_slips WHERE id = $1', [slipId]);
  if (!seen) throw gaMissing();
  await gaBankLock(oc, seen.bank_account_id);
  const s = await oc('SELECT * FROM ga_deposit_slips WHERE id = $1 FOR UPDATE', [slipId]);
  if (s.status !== 'draft') throw gaBankBad('Only a slip not yet deposited is cancelled.');
  const why = gaOptionalText(reason, 'reason', GA_REASON_MAX);
  if (!why) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why the slip is cancelled.');
  await oc(`UPDATE ga_deposit_slips SET status = 'cancelled', cancelled_by_id = $2, cancelled_by = $3, cancelled_at = now(), cancel_reason = $4 WHERE id = $1`,
    [slipId, by.id, by.name, why]);
  const freed = await qc('UPDATE ga_cheques SET deposit_slip_id = NULL, updated_by_id = $2, updated_by = $3, updated_at = now() WHERE deposit_slip_id = $1 RETURNING id',
    [slipId, by.id, by.name]);
  await gaAudit(qc, { bookId: s.book_id, entity: 'deposit_slip', entityId: slipId, action: 'cancel', userId: by.id, userName: by.name, reason: why,
    before: { status: 'draft' }, after: { status: 'cancelled', cheques_freed: freed.map(f => f.id) } });
  return gaSlipView(slipId, qc);
}

// The cash on a slip, drafted as a contra from the cash ledger it came out of (body: { cash_ledger_id, client_key }): the bank debited,
// the cash credited, dated the slip's day. Once per slip (the slip is the voucher's source).
export async function gaSlipCashContra(qc, oc, id, { cash_ledger_id, client_key } = {}, actor) {
  const by = gaBankActor(actor);
  const slipId = gaIdOf(id);
  if (slipId == null) throw gaMissing();
  const seen = await oc('SELECT bank_account_id FROM ga_deposit_slips WHERE id = $1', [slipId]);
  if (!seen) throw gaMissing();
  await gaBankLock(oc, seen.bank_account_id);
  const s = await oc('SELECT * FROM ga_deposit_slips WHERE id = $1 FOR UPDATE', [slipId]);
  if (s.status === 'cancelled') throw gaBankBad('That slip is cancelled.');
  const cash = gaToPaise(s.cash_amount);
  if (cash <= 0) throw gaBankBad('That slip pays in no cash.');
  const account = await gaAccountRow(qc, s.bank_account_id);
  const ledgerId = gaIdOf(cash_ledger_id ?? s.cash_ledger_id);
  if (ledgerId == null) throw gaBankBad('Pick the cash ledger the money came out of.', 'cash_ledger_id');
  const ledger = await oc('SELECT id, name, group_id, book_id, active FROM ga_ledgers WHERE id = $1', [ledgerId]);
  if (!ledger || ledger.book_id !== s.book_id) throw gaError(409, 'GA_WRONG_BOOK', "That ledger isn't one of this book's ledgers.", { field: 'cash_ledger_id' });
  const kinds = await gaGroupKinds(qc, s.book_id);
  if (kinds.get(ledger.group_id)?.is_bank_cash !== true || ledger.id === account.ledger_id) {
    throw gaBankBad(`${ledger.name} is no cash ledger to pay in from.`, 'cash_ledger_id');
  }
  const voucher = await gaCreateTaxedDraft(qc, oc, {
    book_id: s.book_id, voucher_type: 'contra', voucher_date: s.slip_on, narration: `Cash paid into ${account.ledger_name}, slip #${s.id}${s.slip_ref ? ` (${s.slip_ref})` : ''}`,
    reference: s.slip_ref ? `SLIP ${s.slip_ref}` : `SLIP #${s.id}`,
    lines: [{ ledger_id: account.ledger_id, debit_paise: cash, credit_paise: 0 }, { ledger_id: ledger.id, debit_paise: 0, credit_paise: cash }],
    source_type: 'deposit_slip', source_id: s.id, client_key,
  }, by);
  await oc('UPDATE ga_deposit_slips SET contra_voucher_id = $2, cash_ledger_id = $3 WHERE id = $1', [slipId, voucher.id, ledger.id]);
  await gaAudit(qc, { bookId: s.book_id, entity: 'deposit_slip', entityId: slipId, action: 'cash_contra', userId: by.id, userName: by.name,
    after: { voucher_id: voucher.id, cash_ledger_id: ledger.id, cash_paise: cash } });
  return { voucher, slip: (await gaSlipView(slipId, qc)).slip, warnings: voucher.warnings ?? [] };
}

// ── Beneficiaries ────────────────────────────────────────────────────────────────────────────────────────────────

// The book's payees as their banks know them.
export async function gaListBeneficiaries(bookId) {
  const rows = await q(`SELECT b.*, l.name AS ledger_name FROM ga_bank_beneficiaries b JOIN ga_ledgers l ON l.id = b.ledger_id
                         WHERE b.book_id = $1 ORDER BY lower(b.name), b.id`, [bookId]);
  return { beneficiaries: rows };
}

// Keep a party's beneficiary details (body: { book_id, ledger_id, name, beneficiary_code, ifsc, account_last4, mode, email, phone,
// active }): one record per party ledger, made or changed. Never a whole account number.
export async function gaSaveBeneficiary(qc, oc, input, actor) {
  const by = gaBankActor(actor);
  const b = input ?? {};
  const bookId = gaIdOf(b.book_id);
  if (bookId == null) throw gaBankBad('Say which book this payee is in.', 'book_id');
  const ledgerId = gaIdOf(b.ledger_id);
  if (ledgerId == null) throw gaBankBad("Pick the payee's ledger.", 'ledger_id');
  for (const k of ['account_no', 'account_number']) {
    if (b[k] != null && b[k] !== '') throw gaBankBad('General Accounting keeps only the last four digits of an account number.', 'account_last4');
  }
  const ledger = await oc('SELECT id, name, book_id FROM ga_ledgers WHERE id = $1', [ledgerId]);
  if (!ledger || ledger.book_id !== bookId) throw gaError(409, 'GA_WRONG_BOOK', "That ledger isn't one of this book's ledgers.", { field: 'ledger_id' });
  const name = gaOptionalText(b.name, 'name', 200) ?? ledger.name;
  const ifsc = b.ifsc == null || b.ifsc === '' ? null : String(b.ifsc).trim().toUpperCase();
  if (ifsc && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) throw gaBankBad('An IFSC is four letters, a zero and six letters or digits.', 'ifsc');
  const last4 = b.account_last4 == null || b.account_last4 === '' ? null : String(b.account_last4).trim();
  if (last4 && !/^[0-9]{4}$/.test(last4)) throw gaBankBad('Give the last four digits of the account, and only those.', 'account_last4');
  const mode = b.mode == null || b.mode === '' ? 'NEFT' : b.mode;
  if (!['NEFT', 'RTGS', 'IMPS', 'IFT'].includes(mode)) throw gaBankBad('The payment type is NEFT, RTGS, IMPS or IFT (within the bank).', 'mode');
  const email = gaOptionalText(b.email, 'email', 200);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw gaBankBad("That isn't an e-mail address.", 'email');
  const phone = gaOptionalText(b.phone, 'phone', 30);
  if (phone && !/^[+0-9 ()-]{7,30}$/.test(phone)) throw gaBankBad("That isn't a phone number.", 'phone');
  const active = b.active == null ? true : b.active === true;
  const before = await oc('SELECT * FROM ga_bank_beneficiaries WHERE book_id = $1 AND ledger_id = $2 FOR UPDATE', [bookId, ledgerId]);
  const row = await oc(
    `INSERT INTO ga_bank_beneficiaries (book_id, ledger_id, name, beneficiary_code, ifsc, account_last4, mode, email, phone, active, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (book_id, ledger_id) DO UPDATE SET name = EXCLUDED.name, beneficiary_code = EXCLUDED.beneficiary_code, ifsc = EXCLUDED.ifsc,
       account_last4 = EXCLUDED.account_last4, mode = EXCLUDED.mode, email = EXCLUDED.email, phone = EXCLUDED.phone, active = EXCLUDED.active,
       updated_by_id = EXCLUDED.created_by_id, updated_by = EXCLUDED.created_by, updated_at = now()
     RETURNING *`,
    [bookId, ledgerId, name, gaOptionalText(b.beneficiary_code, 'beneficiary_code', 60), ifsc, last4, mode, email, phone, active, by.id, by.name]);
  await gaAudit(qc, { bookId, entity: 'beneficiary', entityId: row.id, action: before ? 'edit' : 'create', userId: by.id, userName: by.name, before, after: row });
  return row;
}

// ── Bulk payments ────────────────────────────────────────────────────────────────────────────────────────────────

// The payments of an account a bulk file can carry, dated from `from` to `to`: posted payment vouchers that pay money out of it to a
// party (its payee: the voucher's party, else its first party line), not paid by a cheque of the register, each with its payee's
// beneficiary details (or what is missing) and the live file it is in already, if any.
export async function gaPayableList(accountId, { from = null, to = null } = {}) {
  const account = await gaAccountRow(q, accountId);
  if (!account) throw gaMissing();
  const end = gaBankDay(to, 'to', 'The end of the period', plantDateStr());
  const start = from == null || from === '' ? null : gaBankDay(from, 'from', 'The start of the period');
  const rows = await gaPayableRows(q, account, { start, end });
  return { account: gaAccountOut(account), from: start, to: end, payments: rows,
    layout: gaPaymentLayoutOf(account.payment_layout), layout_is_default: gaPaymentLayoutProblem(account.payment_layout) != null };
}

async function gaPayableRows(run, account, { start = null, end = null, voucherIds = null } = {}) {
  const kinds = await gaGroupKinds(run, account.book_id);
  const rows = await run(
    `SELECT v.id AS voucher_id, v.number, v.voucher_date, v.narration, v.reference, v.party_ledger_id,
            (SELECT SUM(vl.credit) FROM ga_voucher_lines vl WHERE vl.voucher_id = v.id AND vl.ledger_id = $2) AS amount,
            (SELECT jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'group_id', l.group_id, 'party_type', l.party_type) ORDER BY vl.line_no)
               FROM ga_voucher_lines vl JOIN ga_ledgers l ON l.id = vl.ledger_id WHERE vl.voucher_id = v.id AND vl.debit > 0) AS debits,
            (SELECT bi.batch_id FROM ga_payment_batch_items bi WHERE bi.voucher_id = v.id AND bi.status = 'included' LIMIT 1) AS batch_id,
            (SELECT c.cheque_no FROM ga_cheques c WHERE c.voucher_id = v.id AND c.status = ANY($5::text[]) LIMIT 1) AS cheque_no,
            EXISTS (SELECT 1 FROM ga_voucher_lines bl
                     WHERE bl.voucher_id = v.id AND bl.ledger_id = $2 AND bl.credit > 0
                       AND (EXISTS (SELECT 1 FROM ga_bank_matches m WHERE m.voucher_id = v.id AND m.line_no = bl.line_no AND m.status = 'active')
                         OR EXISTS (SELECT 1 FROM ga_bank_clearances cl WHERE cl.voucher_id = v.id AND cl.line_no = bl.line_no AND cl.status = 'active')))
              AS through_bank
       FROM ga_vouchers v
      WHERE v.book_id = $1 AND v.voucher_type = 'payment' AND v.status = 'posted' AND v.reversed_by_id IS NULL
        AND EXISTS (SELECT 1 FROM ga_voucher_lines vl WHERE vl.voucher_id = v.id AND vl.ledger_id = $2 AND vl.credit > 0)
        AND ($3::text IS NULL OR v.voucher_date >= $3) AND ($4::text IS NULL OR v.voucher_date <= $4)
        AND ($6::int[] IS NULL OR v.id = ANY($6::int[]))
      ORDER BY v.voucher_date, v.id LIMIT 2000`,
    [account.book_id, account.ledger_id, start, end, GA_LIVE_CHEQUE, voucherIds]);
  const payees = new Map();
  const out = [];
  for (const r of rows) {
    const debits = r.debits ?? [];
    const payee = debits.find(d => d.id === r.party_ledger_id) ?? debits.find(d => gaIsPartyLedger(d, kinds));
    // Paid by cheque, or already through the bank (its bank entry matched to a statement line or cleared by hand): the bank has it,
    // and a file would pay it a second time.
    if (!payee || r.cheque_no || r.through_bank) continue;
    if (!payees.has(payee.id)) payees.set(payee.id, (await run('SELECT * FROM ga_bank_beneficiaries WHERE book_id = $1 AND ledger_id = $2', [account.book_id, payee.id]))[0] ?? null);
    const ben = payees.get(payee.id);
    const missing = [];
    if (!ben || !ben.active) missing.push('no beneficiary details');
    else if (!ben.beneficiary_code && !ben.ifsc) missing.push('no beneficiary code or IFSC');
    out.push({
      voucher_id: r.voucher_id, number: r.number, voucher_date: r.voucher_date, narration: r.narration, reference: r.reference,
      amount_paise: gaToPaise(r.amount), payee_ledger_id: payee.id, payee: ben?.name ?? payee.name, batch_id: r.batch_id,
      beneficiary: ben ? { id: ben.id, beneficiary_code: ben.beneficiary_code, ifsc: ben.ifsc, account_last4: ben.account_last4, mode: ben.mode, email: ben.email, phone: ben.phone } : null,
      missing,
    });
  }
  return out;
}

// A bulk-payment file (body: { bank_account_id, voucher_ids, value_on, notes, client_key }): the payments picked, each one this account
// can carry (above) and in no live file yet, written in the account's layout (or the generic one) with the payment day `value_on`; the
// file is kept as it was made, with its SHA-256, and each payment is held to it until the file is cancelled. A payment with no beneficiary
// details goes out with what there is, and the answer warns. One audit row, action 'export'.
export async function gaCreatePaymentBatch(qc, oc, input, actor) {
  const by = gaBankActor(actor);
  const b = input ?? {};
  const accountId = gaIdOf(b.bank_account_id);
  if (accountId == null) throw gaBankBad('Say which account pays.', 'bank_account_id');
  if (!Array.isArray(b.voucher_ids) || !b.voucher_ids.length || b.voucher_ids.length > 500) throw gaBankBad('Pick one to 500 payments.', 'voucher_ids');
  const voucherIds = [...new Set(b.voucher_ids.map(gaIdOf))];
  if (voucherIds.some(v => v == null)) throw gaBankBad('The payments are a list of voucher ids.', 'voucher_ids');
  const key = gaClientKey(b.client_key);
  await gaBankLock(oc, accountId);
  if (key) {
    const again = await oc('SELECT id, created_by_id FROM ga_payment_batches WHERE client_key = $1::uuid', [key]);
    if (again) {
      if (again.created_by_id !== by.id) throw gaError(409, 'GA_DUPLICATE_KEY');
      return { ...(await gaBatchView(again.id, qc)), existing: true, warnings: [] };
    }
  }
  const account = await gaAccountIn(qc, accountId, gaIdOf(b.book_id) ?? null, { kinds: ['bank'] });
  const day = gaBankDay(b.value_on, 'value_on', 'The payment day', plantDateStr());
  const rows = await gaPayableRows(qc, account, { voucherIds });
  for (const id of voucherIds) {
    const r = rows.find(x => x.voucher_id === id);
    if (!r) throw gaBankBad(`Voucher #${id} is no posted payment of ${account.ledger_name} to a payee still to go through the bank (those paid by cheque, or already through the bank, are left out).`, 'voucher_ids');
    if (r.batch_id != null) throw gaError(409, 'GA_EXISTS', `${r.number} is in payment file #${r.batch_id} already: cancel that file first, or leave it out.`);
  }
  const layout = gaPaymentLayoutOf(account.payment_layout);
  const fileRows = rows.map(r => ({
    mode: r.beneficiary?.mode ?? 'NEFT', beneficiary_code: r.beneficiary?.beneficiary_code ?? '', beneficiary_name: r.payee,
    account_last4: r.beneficiary?.account_last4 ?? '', ifsc: r.beneficiary?.ifsc ?? '', amount_paise: r.amount_paise,
    reference: r.number, remarks: (r.narration ?? '').slice(0, 60), email: r.beneficiary?.email ?? '', phone: r.beneficiary?.phone ?? '',
  }));
  const text = gaPaymentFileText(fileRows, layout, { debit_last4: account.account_last4 ?? '', value_on: day });
  const total = rows.reduce((s, r) => s + r.amount_paise, 0);
  const made = await oc(
    `INSERT INTO ga_payment_batches (book_id, bank_account_id, value_on, layout_name, layout, file_name, file_text, file_sha256, line_count, total, notes,
                                     client_key, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5::jsonb, 'payments.csv', $6, $7, $8, $9::numeric, $10, $11::uuid, $12, $13) RETURNING id`,
    [account.book_id, account.id, day, layout.name, JSON.stringify(layout), text, sha256(text), rows.length, gaFromPaise(total),
      gaOptionalText(b.notes, 'notes', 2000), key, by.id, by.name]);
  const fileName = `payments-${account.account_last4 ?? account.id}-${day}-${made.id}.${layout.delimiter === ',' ? 'csv' : 'txt'}`;
  await oc('UPDATE ga_payment_batches SET file_name = $2 WHERE id = $1', [made.id, fileName]);
  for (const r of rows) {
    await oc(`INSERT INTO ga_payment_batch_items (book_id, batch_id, voucher_id, amount, beneficiary_id, payee, mode, created_by_id, created_by)
              VALUES ($1, $2, $3, $4::numeric, $5, $6, $7, $8, $9)`,
    [account.book_id, made.id, r.voucher_id, gaFromPaise(r.amount_paise), r.beneficiary?.id ?? null, r.payee, r.beneficiary?.mode ?? 'NEFT', by.id, by.name]);
  }
  await gaAudit(qc, { bookId: account.book_id, entity: 'payment_batch', entityId: made.id, action: 'export', userId: by.id, userName: by.name,
    after: { account_id: account.id, value_on: day, file_name: fileName, file_sha256: sha256(text), payments: rows.map(r => r.voucher_id), total_paise: total } });
  const warnings = rows.filter(r => r.missing.length).map(r => ({ kind: 'beneficiary_missing', voucher_id: r.voucher_id,
    message: `${r.number} to ${r.payee}: ${r.missing.join(', ')}. Fill them in on the bank's portal, or in Bulk payments › Beneficiaries.` }));
  return { ...(await gaBatchView(made.id, qc)), existing: false, warnings };
}

// An account's payment files, newest first (without the file text).
export async function gaListBatches(accountId) {
  const account = await gaAccountRow(q, accountId);
  if (!account) throw gaMissing();
  const rows = await q(`SELECT id, value_on, layout_name, file_name, file_sha256, line_count, total, status, notes, created_by, created_at, cancelled_by, cancel_reason
                          FROM ga_payment_batches WHERE bank_account_id = $1 ORDER BY id DESC LIMIT 500`, [account.id]);
  return { account: gaAccountOut(account), batches: rows.map(r => money(r, ['total'])) };
}

// One payment file: the file as it was made, and its payments.
export async function gaBatchView(id, run = q) {
  const batchId = gaIdOf(id);
  if (batchId == null) throw gaMissing();
  const batch = (await run('SELECT * FROM ga_payment_batches WHERE id = $1', [batchId]))[0];
  if (!batch) throw gaMissing();
  const items = await run(`SELECT bi.id, bi.voucher_id, bi.amount, bi.payee, bi.mode, bi.status, v.number, v.voucher_date
                             FROM ga_payment_batch_items bi JOIN ga_vouchers v ON v.id = bi.voucher_id WHERE bi.batch_id = $1 ORDER BY bi.id`, [batchId]);
  const { client_key, ...rest } = batch;
  return { batch: money(rest, ['total']), items: items.map(i => money(i, ['amount'])) };
}

// A payment file cancelled (body: { reason }): the bank never took it, so its payments can go in another.
export async function gaCancelPaymentBatch(qc, oc, id, { reason } = {}, actor) {
  const by = gaBankActor(actor);
  const batchId = gaIdOf(id);
  if (batchId == null) throw gaMissing();
  const seen = await oc('SELECT bank_account_id FROM ga_payment_batches WHERE id = $1', [batchId]);
  if (!seen) throw gaMissing();
  await gaBankLock(oc, seen.bank_account_id);
  const batch = await oc('SELECT * FROM ga_payment_batches WHERE id = $1 FOR UPDATE', [batchId]);
  if (batch.status !== 'exported') throw gaBankBad('That file is cancelled already.');
  const why = gaOptionalText(reason, 'reason', GA_REASON_MAX);
  if (!why) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why the file is cancelled (the bank refused it, a payment was wrong…).');
  await oc(`UPDATE ga_payment_batches SET status = 'cancelled', cancelled_by_id = $2, cancelled_by = $3, cancelled_at = now(), cancel_reason = $4 WHERE id = $1`,
    [batchId, by.id, by.name, why]);
  const freed = await qc(`UPDATE ga_payment_batch_items SET status = 'released' WHERE batch_id = $1 AND status = 'included' RETURNING voucher_id`, [batchId]);
  await gaAudit(qc, { bookId: batch.book_id, entity: 'payment_batch', entityId: batchId, action: 'cancel', userId: by.id, userName: by.name, reason: why,
    before: { status: 'exported' }, after: { status: 'cancelled', released: freed.map(f => f.voucher_id) } });
  return gaBatchView(batchId, qc);
}

// An account's bulk-payment layout, checked and kept (null puts the generic layout back).
export async function gaSavePaymentLayout(qc, oc, accountId, layout, actor) {
  if (layout != null) {
    const problem = gaPaymentLayoutProblem(layout);
    if (problem) throw gaBankBad(problem, 'layout');
  }
  return gaSaveAccountLayout(qc, oc, accountId, 'payment', layout == null ? null : gaPaymentLayoutOf(layout), actor);
}

// ── The payment advice ───────────────────────────────────────────────────────────────────────────────────────────

// What a posted payment's payee is told: the amount out of the bank or cash, the day, how (the cheque of the register, the payment file it
// went in, or the voucher's own reference: NEFT/RTGS with its UTR), the bank's own reference once the statement shows it, the bills it
// settled (from the receivables and payables part), and the payee's contact; with the book's name and address for the letter.
export async function gaPaymentAdvice(voucherId) {
  const id = gaIdOf(voucherId);
  if (id == null) throw gaMissing();
  const v = await one(`SELECT v.*, b.name AS book_name FROM ga_vouchers v JOIN ga_books b ON b.id = v.book_id WHERE v.id = $1`, [id]);
  if (!v) throw gaMissing();
  if (v.voucher_type !== 'payment' || v.status !== 'posted') throw gaBankBad('A payment advice is for a posted payment.', 'voucher');
  const kinds = await gaGroupKinds(q, v.book_id);
  const lines = await q(`SELECT vl.line_no, vl.debit, vl.credit, l.id AS ledger_id, l.name, l.group_id, l.party_type, a.id AS account_id, a.account_last4
                           FROM ga_voucher_lines vl JOIN ga_ledgers l ON l.id = vl.ledger_id LEFT JOIN ga_bank_accounts a ON a.ledger_id = l.id
                          WHERE vl.voucher_id = $1 ORDER BY vl.line_no`, [id]);
  const out = lines.filter(l => kinds.get(l.group_id)?.is_bank_cash === true && gaToPaise(l.credit) > 0);
  const payee = lines.find(l => l.ledger_id === v.party_ledger_id) ?? lines.find(l => gaToPaise(l.debit) > 0 && gaIsPartyLedger(l, kinds))
    ?? lines.find(l => gaToPaise(l.debit) > 0);
  const amount = out.reduce((s, l) => s + gaToPaise(l.credit), 0);
  const cheque = await one(`SELECT cheque_no, dated_on, status FROM ga_cheques WHERE voucher_id = $1 ORDER BY (status = ANY($2::text[])) DESC, id DESC LIMIT 1`, [id, GA_LIVE_CHEQUE]);
  const batch = await one(`SELECT b.id, b.file_name, b.value_on, bi.mode FROM ga_payment_batch_items bi JOIN ga_payment_batches b ON b.id = bi.batch_id
                            WHERE bi.voucher_id = $1 AND bi.status = 'included' LIMIT 1`, [id]);
  const bankRef = await one(`SELECT bl.reference, bl.txn_date FROM ga_bank_matches m JOIN ga_bank_lines bl ON bl.id = m.bank_line_id
                              WHERE m.voucher_id = $1 AND m.status = 'active' ORDER BY bl.txn_date LIMIT 1`, [id]);
  let bills = [];
  try {
    bills = (await q(`SELECT b.bill_ref AS ref, b.bill_date, a.amount FROM ga_allocations a JOIN ga_bills b ON b.id = a.bill_id
                       WHERE a.voucher_id = $1 AND a.status = 'active' ORDER BY b.bill_date NULLS LAST, b.id`, [id])).map(r => ({ ref: r.ref, bill_date: r.bill_date, amount_paise: gaToPaise(r.amount) }));
  } catch { bills = []; }
  const contact = payee ? await one('SELECT name, email, phone, beneficiary_code, ifsc, account_last4 FROM ga_bank_beneficiaries WHERE book_id = $1 AND ledger_id = $2', [v.book_id, payee.ledger_id]) : null;
  const letterhead = await one(`SELECT b.name, be.address, be.city, be.state, be.gstin FROM ga_books b LEFT JOIN billing_entities be ON be.id = b.billing_entity_id WHERE b.id = $1`, [v.book_id]);
  const mode = cheque ? 'cheque' : batch ? (batch.mode ?? 'NEFT') : (/^(neft|rtgs|imps|upi)\b/i.exec(v.reference ?? '')?.[1]?.toUpperCase() ?? null);
  return {
    voucher: { id: v.id, number: v.number, voucher_date: v.voucher_date, narration: v.narration, reference: v.reference, book_id: v.book_id },
    book_name: v.book_name, letterhead, payee: contact?.name ?? payee?.name ?? null, payee_ledger_id: payee?.ledger_id ?? null,
    amount_paise: amount, paid_on: v.voucher_date, mode,
    instrument: cheque ? `cheque ${cheque.cheque_no} of ${cheque.dated_on}` : (bankRef?.reference ?? v.reference ?? null),
    paid_from: out.map(l => ({ ledger_id: l.ledger_id, name: l.name, account_last4: l.account_last4 })),
    bank_reference: bankRef ? { reference: bankRef.reference, txn_date: bankRef.txn_date } : null,
    batch: batch ? { id: batch.id, file_name: batch.file_name, value_on: batch.value_on } : null,
    bills, contact: contact ? { email: contact.email, phone: contact.phone } : null,
  };
}

// ── Cash counts ──────────────────────────────────────────────────────────────────────────────────────────────────

// A cash account's counts, newest first.
export async function gaListCashCounts(accountId) {
  const account = await gaAccountRow(q, accountId);
  if (!account) throw gaMissing();
  const rows = await q('SELECT * FROM ga_cash_counts WHERE bank_account_id = $1 ORDER BY counted_on DESC, id DESC LIMIT 500', [account.id]);
  return { account: gaAccountOut(account), counts: rows.map(r => { const { client_key, ...rest } = r; return money(rest, ['counted', 'book_balance', 'difference']); }) };
}

// A quick count of a cash float (body: { bank_account_id, counted_on, denominations: { "500": 12, …, other_paise }, notes, client_key }):
// what was counted, the books' balance that day, and the difference (more than the books is a plus). A difference is warned about,
// never refused: the person decides what to do with it (a voucher for a shortage is entered by the normal path).
export async function gaRecordCashCount(qc, oc, input, actor) {
  const by = gaBankActor(actor);
  const b = input ?? {};
  const accountId = gaIdOf(b.bank_account_id);
  if (accountId == null) throw gaBankBad('Say which cash account was counted.', 'bank_account_id');
  const key = gaClientKey(b.client_key);
  await gaBankLock(oc, accountId);
  if (key) {
    const again = await oc('SELECT id, created_by_id FROM ga_cash_counts WHERE client_key = $1::uuid', [key]);
    if (again) {
      if (again.created_by_id !== by.id) throw gaError(409, 'GA_DUPLICATE_KEY');
      const row = await oc('SELECT * FROM ga_cash_counts WHERE id = $1', [again.id]);
      const { client_key, ...rest } = row;
      return { count: money(rest, ['counted', 'book_balance', 'difference']), existing: true, warnings: [] };
    }
  }
  const account = await gaAccountIn(qc, accountId, gaIdOf(b.book_id) ?? null, { kinds: ['cash'] });
  const day = gaBankDay(b.counted_on, 'counted_on', 'The day of the count', plantDateStr());
  const d = b.denominations;
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw gaBankBad('The count is an object of note to number of pieces.', 'denominations');
  const clean = {};
  for (const [k, v] of Object.entries(d)) {
    if (v == null || v === '' || v === 0) continue;
    if (!/^(500|200|100|50|20|10|5|2|1|other_paise)$/.test(k)) throw gaBankBad(`₹${k} is no note or coin this count takes.`, 'denominations');
    clean[k] = v;
  }
  let counted;
  try { counted = gaCountTotal(clean); } catch (e) { throw gaBankBad(e.message, 'denominations'); }
  if (counted >= GA_MAX_PAISE) throw gaBankBad('That is more cash than a count can hold.', 'denominations');
  const book = await gaLedgerBalance(qc, account.ledger_id, day);
  const difference = counted - book;
  const made = await oc(
    `INSERT INTO ga_cash_counts (book_id, bank_account_id, counted_on, denominations, counted, book_balance, difference, notes, client_key,
                                 counted_by_id, counted_by, created_by_id, created_by)
     VALUES ($1, $2, $3, $4::jsonb, $5::numeric, $6::numeric, $7::numeric, $8, $9::uuid, $10, $11, $10, $11) RETURNING *`,
    [account.book_id, account.id, day, JSON.stringify(clean), gaFromPaise(counted), gaFromPaise(book), gaFromPaise(difference),
      gaOptionalText(b.notes, 'notes', 2000), key, by.id, by.name]);
  const { client_key, ...rest } = made;
  const count = money(rest, ['counted', 'book_balance', 'difference']);
  await gaAudit(qc, { bookId: account.book_id, entity: 'cash_count', entityId: made.id, action: 'count', userId: by.id, userName: by.name, after: count });
  const warnings = difference === 0 ? [] : [{ kind: difference < 0 ? 'cash_short' : 'cash_over',
    message: `${account.ledger_name} counted ${gaFormatINR(counted)} against ${gaFormatINR(book)} in the books: ${difference < 0 ? 'short by' : 'over by'} ${gaFormatINR(Math.abs(difference))}.` }];
  return { count, existing: false, warnings };
}
