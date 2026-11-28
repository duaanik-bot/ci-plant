// General Accounting — Cash and banking (design 2026-11-20 §8.5; master design §4 rows A, B2, B13, B14, B43, C5). The S5 slice's
// server logic behind routes/ga-banking.js; the cheque register, deposit slips, bulk payments and cash counts are in
// ga-banking-cheques.js beside it, and everything that needs no database is client/src/lib/general-accounting/banking.js.
//
//   accounts        a bank or cash ledger registered as an account: bank, branch, IFSC and the LAST FOUR digits only (never a whole
//                   account number), or a person-held cash float with its holder and limit
//   the books       the cash book or bank book of an account: opening, every posted entry with its running balance and whether the
//                   bank has passed it (cleared = an active match to a statement line, or a bank date set by hand), closing
//   transfers       money from one account to another: a contra DRAFT through gaCreateTaxedDraft, posted by the normal path
//   statements      lines read in the browser (CSV or Excel, columns mapped and the mapping kept for the account), fingerprinted here:
//                   a line already in the account's statements is refused, a file seen before is warned about
//   matching        suggestions (gaSuggestMatches), confirm and undo, one line to several entries or several lines to one entry, a
//                   draft voucher from unmatched lines (one each, F7, or one for them all, Alt+F7), a line set aside with a reason, a
//                   book entry cleared by hand with its bank date (Alt+R)
//   reconciliation  as on a day: the balance as per the books against the statement's, what is uncleared on each side, the
//                   difference; completed, it is a snapshot that is never changed (a trigger holds it), and its history stays
//
// The writes take the transaction's `qc` / `oc` and nothing else (the pool is one client on Vercel), and append their gaAudit row in
// the same transaction. A route asks gaRequire BEFORE it opens the transaction. Every write that touches an account's statement lines,
// matches or reconciliations takes the ACCOUNT's advisory lock first (gaBankLock), then the rows it changes, then whatever it hands to
// the voucher engine (gaCreateTaxedDraft takes its source lock after): the one order, so two of them never wait on each other in a
// circle. None of these functions posts or mints a number: a voucher made here is a draft, submitted by the normal path
// (/general-accounting/vouchers/:id/submit), so no route of this slice is a minting route. Only the demo seed submits.
//
// Money is WHOLE PAISE in JS and in the API (fields end in _paise) and NUMERIC in the database, written with gaFromPaise.
import { createHash, randomUUID } from 'node:crypto';
import { q, one } from './db.js';
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { GA_BANK_CASH_GROUPS, GA_PARTY_GROUPS } from './ga-groups.js';
import { gaCreateLedger, gaIdOf, gaOptionalText } from './ga-masters.js';
import {
  gaApproveVoucher, gaClientKey, gaCreateTaxedDraft, gaGroupKinds, gaIsPartyLedger, gaSubmitVoucher, gaVoucherDate,
} from './ga-vouchers.js';
import { plantDateStr } from './plant-calendar.js';
import { gaIsValidDate } from '../../client/src/lib/general-accounting/fy.js';
import { GA_MAX_PAISE, gaFormatINR, gaFromPaise, gaToPaise } from '../../client/src/lib/general-accounting/money.js';
import {
  GA_BANK_KINDS, gaBrsFigures, gaFindStatementHeader, gaIfscProblem, gaLineFingerprintText, gaMatchProblem, gaParseCsv,
  gaSavedMappingOf, gaStatementLines, gaStatementSummary, gaSuggestMatches,
} from '../../client/src/lib/general-accounting/banking.js';

const GA_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GA_LINES_MAX = 20000;          // lines in one statement upload
const GA_OPEN_MAX = 3000;            // open items a matching screen is sent; past it, it says so
const GA_SET_MAX = 50;               // lines or entries in one match set
const GA_TEXT = { bank_name: 120, branch: 120, holder: 120, notes: 2000, reason: 500, file_name: 255, description: 500, reference: 100 };

// ── Small pieces ─────────────────────────────────────────────────────────────────────────────────────────────────

export const gaBankBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
const gaMissing = () => gaError(404, 'GA_NOT_FOUND');

// Who is acting: a write with nobody to blame is a bug in the caller.
export function gaBankActor(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!Number.isSafeInteger(actor?.id) || !name) throw new Error('A banking write needs to know who is acting: pass { id, name, roles }');
  return { id: actor.id, name, roles: Array.isArray(actor.roles) ? actor.roles : [] };
}

// The account's lock: every write to its statement lines, matches, clearances, reconciliations, cheques and slips takes it first.
export const gaBankLock = (oc, accountId) => oc('SELECT pg_advisory_xact_lock(764150, $1::int)', [accountId]);

// A whole number of paise, as an amount: above zero (or zero, when `zero`) and under GA_MAX_PAISE.
export function gaBankPaise(value, field, what = 'The amount', { zero = false } = {}) {
  if (!Number.isSafeInteger(value) || value < 0 || (!zero && value === 0) || value >= GA_MAX_PAISE) {
    throw gaError(400, 'GA_BAD_AMOUNT', `${what} is a whole number of paise${zero ? '' : ', above zero'}, under ₹1 lakh crore.`, { field });
  }
  return value;
}

// A day written YYYY-MM-DD: a real one, or the default when absent.
export function gaBankDay(value, field, what, fallback = undefined) {
  if ((value == null || value === '') && fallback !== undefined) return fallback;
  if (!gaIsValidDate(value)) throw gaError(400, 'GA_BAD_DATE', `${what} isn't a valid date. Write it as YYYY-MM-DD.`, { field });
  return value;
}

const gaUuidOf = value => (typeof value === 'string' && GA_UUID.test(value) ? value.toLowerCase() : null);
const sha256 = text => createHash('sha256').update(text).digest('hex');
const gaOut = (row, money) => {
  if (!row) return row;
  const out = { ...row };
  for (const col of money) { if (col in out) { out[`${col}_paise`] = out[col] == null ? null : gaToPaise(out[col]); delete out[col]; } }
  return out;
};

// ── Accounts ─────────────────────────────────────────────────────────────────────────────────────────────────────

const GA_ACCOUNT_COLS = `a.id, a.book_id, a.ledger_id, a.kind, a.bank_name, a.branch, a.account_last4, a.ifsc, a.holder, a.holder_user_id,
  a.float_limit, a.active, a.notes, a.statement_mapping, a.payment_layout, a.cheque_layout, a.created_by, a.created_at, a.updated_by,
  a.updated_at, l.name AS ledger_name, l.code AS ledger_code, l.active AS ledger_active, l.group_id, g.name AS group_name`;
const GA_ACCOUNT_FROM = 'ga_bank_accounts a JOIN ga_ledgers l ON l.id = a.ledger_id JOIN ga_groups g ON g.id = l.group_id';

// One account, with its ledger's name and group, read with `run` (the pool's q, or a transaction's qc). null when there is none.
export async function gaAccountRow(run, accountId, { lock = false } = {}) {
  const id = gaIdOf(accountId);
  if (id == null) return null;
  const rows = await run(`SELECT ${GA_ACCOUNT_COLS} FROM ${GA_ACCOUNT_FROM} WHERE a.id = $1${lock ? ' FOR UPDATE OF a' : ''}`, [id]);
  return rows[0] ?? null;
}
export const gaAccountOut = row => gaOut(row, ['float_limit', 'balance']);

// The account a write names, in the book the route authorised, or a refusal: 404 for none, 409 for another book's.
export async function gaAccountIn(run, accountId, bookId, { kinds = null, lock = false } = {}) {
  const account = await gaAccountRow(run, accountId, { lock });
  if (!account) throw gaError(404, 'GA_NOT_FOUND', 'That bank or cash account could not be found.');
  if (bookId != null && account.book_id !== bookId) throw gaError(409, 'GA_WRONG_BOOK', "That account isn't one of this book's.");
  if (kinds && !kinds.includes(account.kind)) {
    throw gaBankBad(`${account.ledger_name} is a ${account.kind} account: this is for ${kinds.join(' or ')} accounts.`, 'bank_account_id');
  }
  return account;
}

// A posted balance of a ledger as on a day (debit positive), in paise.
export async function gaLedgerBalance(run, ledgerId, asOn) {
  const rows = await run(
    `SELECT COALESCE(SUM(l.debit - l.credit), 0) AS balance FROM ga_voucher_lines l JOIN ga_vouchers v ON v.id = l.voucher_id
      WHERE l.ledger_id = $1 AND v.status = 'posted' AND v.voucher_date <= $2`, [ledgerId, asOn]);
  return gaToPaise(rows[0]?.balance);
}

// The groups of a book under Cash-in-Hand (itself included): a ledger there is cash, any other bank-or-cash ledger is a bank.
async function gaCashGroupIds(run, bookId) {
  const rows = await run(
    `WITH RECURSIVE walk AS (
       SELECT id FROM ga_groups WHERE book_id = $1 AND lower(name) = lower($2)
       UNION SELECT g.id FROM ga_groups g JOIN walk w ON g.parent_id = w.id WHERE g.book_id = $1)
     SELECT id FROM walk`, [bookId, GA_BANK_CASH_GROUPS[1]]);
  return new Set(rows.map(r => r.id));
}

// The book's accounts with their balance as on `asOn`, their unmatched statement lines and uncleared book entries, the last statement
// day, the last completed reconciliation and the last cash count; then the bank and cash ledgers not registered yet, each with the kind
// its group suggests; and whether a bank feed is connected (it never is in this build: a statement is uploaded instead).
export async function gaListBankAccounts(bookId, { asOn = plantDateStr() } = {}) {
  const day = gaBankDay(asOn, 'as_on', 'The day', plantDateStr());
  const rows = await q(
    `SELECT ${GA_ACCOUNT_COLS},
            (SELECT COALESCE(SUM(vl.debit - vl.credit), 0) FROM ga_voucher_lines vl JOIN ga_vouchers v ON v.id = vl.voucher_id
              WHERE vl.ledger_id = a.ledger_id AND v.status = 'posted' AND v.voucher_date <= $2) AS balance,
            (SELECT COUNT(*)::int FROM ga_bank_lines bl WHERE bl.bank_account_id = a.id AND bl.status = 'unmatched') AS unmatched_lines,
            (SELECT COUNT(*)::int FROM ga_voucher_lines vl JOIN ga_vouchers v ON v.id = vl.voucher_id
               LEFT JOIN ga_vouchers ro ON ro.id = v.reversal_of_id
              WHERE vl.ledger_id = a.ledger_id AND v.status = 'posted' AND v.voucher_type <> 'opening' AND COALESCE(ro.voucher_type, '') <> 'opening'
                AND NOT EXISTS (SELECT 1 FROM ga_bank_matches m WHERE m.voucher_id = vl.voucher_id AND m.line_no = vl.line_no AND m.status = 'active')
                AND NOT EXISTS (SELECT 1 FROM ga_bank_clearances c WHERE c.voucher_id = vl.voucher_id AND c.line_no = vl.line_no AND c.status = 'active'))
              AS uncleared_entries,
            (SELECT MAX(bl.txn_date) FROM ga_bank_lines bl WHERE bl.bank_account_id = a.id) AS last_statement_on,
            (SELECT jsonb_build_object('id', r.id, 'as_on', r.as_on, 'difference', r.difference, 'completed_by', r.completed_by)
               FROM ga_bank_recons r WHERE r.bank_account_id = a.id AND r.status = 'completed' ORDER BY r.as_on DESC, r.id DESC LIMIT 1) AS last_recon,
            (SELECT jsonb_build_object('id', c.id, 'counted_on', c.counted_on, 'difference', c.difference)
               FROM ga_cash_counts c WHERE c.bank_account_id = a.id ORDER BY c.counted_on DESC, c.id DESC LIMIT 1) AS last_count
       FROM ${GA_ACCOUNT_FROM}
      WHERE a.book_id = $1
      ORDER BY a.active DESC, (a.kind = 'bank') DESC, lower(l.name), a.id`, [bookId, day]);
  const kinds = await gaGroupKinds(q, bookId);
  const cashGroups = await gaCashGroupIds(q, bookId);
  const loose = await q(
    `SELECT l.id, l.name, l.group_id, g.name AS group_name FROM ga_ledgers l JOIN ga_groups g ON g.id = l.group_id
      WHERE l.book_id = $1 AND l.active AND NOT EXISTS (SELECT 1 FROM ga_bank_accounts a WHERE a.ledger_id = l.id)
      ORDER BY lower(l.name), l.id`, [bookId]);
  const feed = await one(`SELECT status, notes FROM ga_connectors WHERE book_id = $1 AND code = 'bank_feed'`, [bookId]);
  const money = v => (v == null ? null : gaToPaise(v));
  return {
    as_on: day,
    accounts: rows.map(r => ({
      ...gaAccountOut(r),
      last_recon: r.last_recon ? { ...r.last_recon, difference_paise: money(r.last_recon.difference), difference: undefined } : null,
      last_count: r.last_count ? { ...r.last_count, difference_paise: money(r.last_count.difference), difference: undefined } : null,
      over_limit: r.kind === 'cash' && r.float_limit != null && gaToPaise(r.balance) > gaToPaise(r.float_limit),
      below_zero: r.kind === 'cash' && gaToPaise(r.balance) < 0,
    })),
    unregistered: loose.filter(l => kinds.get(l.group_id)?.is_bank_cash === true)
      .map(l => ({ ledger_id: l.id, name: l.name, group_name: l.group_name, kind: cashGroups.has(l.group_id) ? 'cash' : 'bank' })),
    bank_feed: { status: feed?.status ?? 'not_configured', connected: false },
  };
}

// The details an account carries, checked: `current` is the row being edited (null for a new one). Only fields that are present are
// read on an edit. A whole account number is never taken: only its last four digits.
function gaAccountFields(b, current = null) {
  const out = {};
  const given = key => b[key] !== undefined || current == null;
  for (const key of ['account_no', 'account_number', 'full_account_no']) {
    if (b[key] != null && b[key] !== '') {
      throw gaBankBad('General Accounting keeps only the last four digits of an account number. Send those as account_last4.', 'account_last4');
    }
  }
  if (given('kind')) {
    const kind = b.kind ?? current?.kind ?? 'bank';
    if (!GA_BANK_KINDS.some(k => k.key === kind)) throw gaBankBad('An account is a bank account, cash, a card or a wallet.', 'kind');
    out.kind = kind;
  }
  for (const key of ['bank_name', 'branch', 'holder', 'notes']) if (given(key)) out[key] = gaOptionalText(b[key], key, GA_TEXT[key]);
  if (given('account_last4')) {
    const last4 = b.account_last4 == null || b.account_last4 === '' ? null : String(b.account_last4).trim();
    if (last4 != null && !/^[0-9]{4}$/.test(last4)) {
      throw gaBankBad('Give the last four digits of the account number, and only those: General Accounting keeps no whole account number.', 'account_last4');
    }
    out.account_last4 = last4;
  }
  if (given('ifsc')) {
    const ifsc = b.ifsc == null || b.ifsc === '' ? null : String(b.ifsc).trim().toUpperCase();
    const problem = gaIfscProblem(ifsc);
    if (problem) throw gaBankBad(problem, 'ifsc');
    out.ifsc = ifsc;
  }
  if (given('holder_user_id')) {
    const id = b.holder_user_id == null || b.holder_user_id === '' ? null : gaIdOf(b.holder_user_id);
    if (b.holder_user_id != null && b.holder_user_id !== '' && id == null) throw gaBankBad("The holder isn't a login.", 'holder_user_id');
    out.holder_user_id = id;
  }
  if (given('float_limit_paise')) {
    out.float_limit = b.float_limit_paise == null || b.float_limit_paise === ''
      ? null : gaFromPaise(gaBankPaise(b.float_limit_paise, 'float_limit_paise', 'The float limit', { zero: true }));
  }
  if (current != null && b.active !== undefined) {
    if (typeof b.active !== 'boolean') throw gaBankBad('Switched on is true or false.', 'active');
    out.active = b.active;
  }
  // Cash has no bank: what a cash account was sent of a bank's details is not kept.
  const kind = out.kind ?? current?.kind;
  if (kind === 'cash') { out.bank_name = null; out.branch = null; out.account_last4 = null; out.ifsc = null; }
  return out;
}

const gaAccountAudit = row => {
  if (!row) return row;
  const { statement_mapping, payment_layout, cheque_layout, ...rest } = gaAccountOut(row);
  return { ...rest, has_statement_mapping: statement_mapping != null, has_payment_layout: payment_layout != null, has_cheque_layout: cheque_layout != null };
};

// Register a bank or cash ledger as an account (body: { book_id, ledger_id, kind, bank_name, branch, account_last4, ifsc, holder,
// holder_user_id, float_limit_paise, notes }), or make the ledger too ({ new_ledger: { name, group_id, code } } in place of ledger_id),
// under a bank-or-cash group of the book. A ledger is one account at most (409 GA_EXISTS).
export async function gaCreateBankAccount(qc, oc, input, actor) {
  const by = gaBankActor(actor);
  const b = input ?? {};
  const bookId = gaIdOf(b.book_id);
  if (bookId == null) throw gaBankBad('Say which book this account is for.', 'book_id');
  const fields = gaAccountFields(b);
  const kinds = await gaGroupKinds(qc, bookId);
  let ledgerId = b.ledger_id == null || b.ledger_id === '' ? null : gaIdOf(b.ledger_id);
  if (ledgerId == null) {
    const n = b.new_ledger;
    if (!n || typeof n !== 'object') throw gaBankBad('Pick the bank or cash ledger this account is, or name a new one.', 'ledger_id');
    const groupId = gaIdOf(n.group_id);
    if (groupId == null || kinds.get(groupId)?.is_bank_cash !== true) {
      throw gaBankBad(`A bank or cash account sits under ${GA_BANK_CASH_GROUPS.join(', ')} (or a group beneath one).`, 'new_ledger.group_id');
    }
    ledgerId = (await gaCreateLedger(qc, oc, { book_id: bookId, group_id: groupId, name: n.name, code: n.code }, by)).id;
  }
  const ledger = await oc('SELECT id, name, group_id, active FROM ga_ledgers WHERE id = $1 AND book_id = $2 FOR KEY SHARE', [ledgerId, bookId]);
  if (!ledger) throw gaError(409, 'GA_WRONG_BOOK', "That ledger isn't one of this book's ledgers.", { field: 'ledger_id' });
  if (!ledger.active) throw gaError(409, 'GA_LEDGER_INACTIVE', `${ledger.name} is switched off: switch it on in the chart of accounts first.`);
  if (kinds.get(ledger.group_id)?.is_bank_cash !== true) {
    throw gaBankBad(`${ledger.name} isn't a bank or cash ledger: it would sit under ${GA_BANK_CASH_GROUPS.join(', ')}.`, 'ledger_id');
  }
  const made = await oc(
    `INSERT INTO ga_bank_accounts (book_id, ledger_id, kind, bank_name, branch, account_last4, ifsc, holder, holder_user_id, float_limit, notes,
                                   created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::numeric, $11, $12, $13)
     ON CONFLICT (ledger_id) DO NOTHING RETURNING id`,
    [bookId, ledgerId, fields.kind, fields.bank_name, fields.branch, fields.account_last4, fields.ifsc, fields.holder, fields.holder_user_id,
      fields.float_limit, fields.notes, by.id, by.name]);
  if (!made) throw gaError(409, 'GA_EXISTS', `${ledger.name} is already an account in Banking.`, { field: 'ledger_id' });
  const after = await gaAccountRow(qc, made.id);
  await gaAudit(qc, { bookId, entity: 'bank_account', entityId: made.id, action: 'create', userId: by.id, userName: by.name, after: gaAccountAudit(after) });
  return gaAccountOut(after);
}

// Edit an account's details (any of the fields above, and `active`). A save that changes nothing writes nothing.
export async function gaUpdateBankAccount(qc, oc, id, input, actor) {
  const by = gaBankActor(actor);
  const before = await gaAccountRow(qc, id, { lock: true });
  if (!before) throw gaMissing();
  const fields = gaAccountFields(input ?? {}, before);
  const changed = Object.keys(fields).filter(k => (k === 'float_limit'
    ? (fields[k] == null ? null : gaToPaise(fields[k])) !== (before[k] == null ? null : gaToPaise(before[k]))
    : fields[k] !== before[k]));
  if (!changed.length) return gaAccountOut(before);
  await oc(
    `UPDATE ga_bank_accounts SET ${changed.map((k, i) => `${k} = $${i + 2}${k === 'float_limit' ? '::numeric' : ''}`).join(', ')},
            updated_by_id = $${changed.length + 2}, updated_by = $${changed.length + 3}, updated_at = now()
      WHERE id = $1`, [before.id, ...changed.map(k => fields[k]), by.id, by.name]);
  const after = await gaAccountRow(qc, before.id);
  await gaAudit(qc, {
    bookId: before.book_id, entity: 'bank_account', entityId: before.id, action: 'edit', userId: by.id, userName: by.name,
    before: gaAccountAudit(before), after: gaAccountAudit(after),
  });
  return gaAccountOut(after);
}

// Keep an account's cheque print layout or its bank's bulk-payment layout (`which`: 'cheque' | 'payment'), already checked by the
// caller (ga-banking-cheques.js normalises both); null puts the default back.
export async function gaSaveAccountLayout(qc, oc, id, which, layout, actor) {
  const by = gaBankActor(actor);
  const col = { cheque: 'cheque_layout', payment: 'payment_layout' }[which];
  if (!col) throw new Error(`gaSaveAccountLayout: which is cheque or payment, not ${which}`);
  const before = await gaAccountRow(qc, id, { lock: true });
  if (!before) throw gaMissing();
  await oc(`UPDATE ga_bank_accounts SET ${col} = $2::jsonb, updated_by_id = $3, updated_by = $4, updated_at = now() WHERE id = $1`,
    [before.id, layout == null ? null : JSON.stringify(layout), by.id, by.name]);
  await gaAudit(qc, {
    bookId: before.book_id, entity: 'bank_account', entityId: before.id, action: `${which}_layout`, userId: by.id, userName: by.name,
    before: { [col]: before[col] }, after: { [col]: layout },
  });
  return gaAccountOut(await gaAccountRow(qc, before.id));
}

// ── Book entries: the posted lines of an account's ledger ───────────────────────────────────────────────────────────

// The columns every read of book entries takes: the line, its voucher, what it is against, how it stands with the bank (its active
// match set and the bank day of it, or its clearance by hand), its cheque, and whether it is the opening (brought forward: never
// an uncleared item) or one of a reversed pair that cancel each other with neither passed by the bank.
const GA_ENTRY_SELECT = `
  SELECT vl.voucher_id, vl.line_no, vl.debit, vl.credit, vl.narration AS line_narration,
         v.number, v.voucher_date, v.voucher_type, v.narration, v.reference, v.posted_at, v.party_ledger_id, v.reversal_of_id, v.reversed_by_id,
         pl.name AS party_name,
         (SELECT string_agg(DISTINCT ol.name, ', ') FROM ga_voucher_lines o JOIN ga_ledgers ol ON ol.id = o.ledger_id
           WHERE o.voucher_id = v.id AND o.ledger_id <> vl.ledger_id) AS against,
         mt.set_key, mt.bank_on AS matched_on, mt.method AS match_method,
         cl.id AS clearance_id, cl.bank_on AS cleared_on,
         ch.id AS cheque_id, ch.cheque_no, ch.status AS cheque_status,
         (v.voucher_type = 'opening' OR COALESCE(ro.voucher_type, '') = 'opening') AS is_opening,
         (mt.set_key IS NULL AND cl.id IS NULL AND EXISTS (
            SELECT 1 FROM ga_vouchers pv JOIN ga_voucher_lines pl2 ON pl2.voucher_id = pv.id AND pl2.line_no = vl.line_no
             WHERE pv.status = 'posted' AND (pv.id = v.reversed_by_id OR pv.id = v.reversal_of_id)
               AND pv.voucher_date <= $AS_ON
               AND NOT EXISTS (SELECT 1 FROM ga_bank_matches m2 WHERE m2.voucher_id = pv.id AND m2.line_no = pl2.line_no AND m2.status = 'active')
               AND NOT EXISTS (SELECT 1 FROM ga_bank_clearances c2 WHERE c2.voucher_id = pv.id AND c2.line_no = pl2.line_no AND c2.status = 'active')))
           AS cancelled_pair
    FROM ga_voucher_lines vl
    JOIN ga_vouchers v ON v.id = vl.voucher_id
    LEFT JOIN ga_vouchers ro ON ro.id = v.reversal_of_id
    LEFT JOIN ga_ledgers pl ON pl.id = v.party_ledger_id
    LEFT JOIN LATERAL (
      SELECT m.set_key, MAX(bl.txn_date) AS bank_on, MIN(m.method) AS method
        FROM ga_bank_matches m JOIN ga_bank_lines bl ON bl.id = m.bank_line_id
       WHERE m.voucher_id = vl.voucher_id AND m.line_no = vl.line_no AND m.status = 'active'
       GROUP BY m.set_key LIMIT 1) mt ON true
    LEFT JOIN ga_bank_clearances cl ON cl.voucher_id = vl.voucher_id AND cl.line_no = vl.line_no AND cl.status = 'active'
    LEFT JOIN LATERAL (
      SELECT c.id, c.cheque_no, c.status FROM ga_cheques c
       WHERE c.voucher_id = v.id AND c.bank_account_id = $ACCOUNT
       ORDER BY (c.status IN ('issued', 'received', 'deposited')) DESC, c.id DESC LIMIT 1) ch ON true`;
const gaEntrySql = (where, { asOnParam, accountParam }) => `${GA_ENTRY_SELECT.replace('$AS_ON', asOnParam).replace('$ACCOUNT', accountParam)}
   WHERE ${where}`;

export function gaEntryOut(r) {
  return {
    voucher_id: r.voucher_id, line_no: r.line_no, number: r.number, voucher_date: r.voucher_date, voucher_type: r.voucher_type,
    narration: r.narration, line_narration: r.line_narration, reference: r.reference, party_ledger_id: r.party_ledger_id, party_name: r.party_name,
    against: r.against, debit_paise: gaToPaise(r.debit), credit_paise: gaToPaise(r.credit),
    set_key: r.set_key ?? null, matched_on: r.matched_on ?? null, match_method: r.match_method ?? null,
    clearance_id: r.clearance_id ?? null, cleared_on: r.cleared_on ?? null,
    cleared: Boolean(r.set_key || r.clearance_id), bank_on: r.matched_on ?? r.cleared_on ?? null,
    cheque_id: r.cheque_id ?? null, cheque_no: r.cheque_no ?? null, cheque_status: r.cheque_status ?? null,
    is_opening: r.is_opening === true, cancelled_pair: r.cancelled_pair === true,
    reversal_of_id: r.reversal_of_id, reversed_by_id: r.reversed_by_id,
  };
}

// An account's cash or bank book from `from` to `to` (either may be left out: from the beginning, to today): the opening, every posted
// entry in order (date, the order it posted, the voucher, the line) with the running balance after it and how it stands with the bank,
// the totals and the closing; and the vouchers on the account that are not posted yet (drafts and those waiting for an Approver),
// which are not in the books but are on their way. A pool read.
export async function gaBankBook(accountId, { from = null, to = null } = {}) {
  const account = await gaAccountRow(q, accountId);
  if (!account) throw gaMissing();
  const end = gaBankDay(to, 'to', 'The end of the period', plantDateStr());
  const start = from == null || from === '' ? null : gaBankDay(from, 'from', 'The start of the period');
  if (start && start > end) throw gaError(400, 'GA_BAD_DATE', 'The start date comes after the end date.', { field: 'from' });
  const opening = start ? await gaLedgerBalance(q, account.ledger_id, gaDayBeforeText(start)) : 0;
  const rows = await q(gaEntrySql(`vl.ledger_id = $1 AND v.status = 'posted' AND ($2::text IS NULL OR v.voucher_date >= $2) AND v.voucher_date <= $3
      ORDER BY v.voucher_date, v.posted_at, v.id, vl.line_no LIMIT ${GA_OPEN_MAX * 2 + 1}`, { asOnParam: '$3', accountParam: '$4' }),
  [account.ledger_id, start, end, account.id]);
  let balance = opening;
  let debit = 0;
  let credit = 0;
  const entries = rows.slice(0, GA_OPEN_MAX * 2).map(r => {
    const e = gaEntryOut(r);
    debit += e.debit_paise;
    credit += e.credit_paise;
    balance += e.debit_paise - e.credit_paise;
    return { ...e, balance_paise: balance };
  });
  const pending = await q(
    `SELECT v.id AS voucher_id, v.number, v.voucher_date, v.voucher_type, v.status, v.narration, v.created_by,
            SUM(vl.debit) AS debit, SUM(vl.credit) AS credit
       FROM ga_vouchers v JOIN ga_voucher_lines vl ON vl.voucher_id = v.id AND vl.ledger_id = $1
      WHERE v.status IN ('draft', 'submitted')
      GROUP BY v.id ORDER BY v.voucher_date, v.id LIMIT 100`, [account.ledger_id]);
  const closing = entries.length === rows.length ? balance : await gaLedgerBalance(q, account.ledger_id, end);
  return {
    account: gaAccountOut(account), from: start, to: end, opening_paise: opening, entries, truncated: rows.length > entries.length,
    total_debit_paise: debit, total_credit_paise: credit, closing_paise: closing,
    uncleared: {
      count: entries.filter(e => !e.cleared && !e.is_opening && !e.cancelled_pair).length,
      debit_paise: entries.filter(e => !e.cleared && !e.is_opening && !e.cancelled_pair).reduce((s, e) => s + e.debit_paise, 0),
      credit_paise: entries.filter(e => !e.cleared && !e.is_opening && !e.cancelled_pair).reduce((s, e) => s + e.credit_paise, 0),
    },
    pending: pending.map(p => ({ ...gaOut(p, ['debit', 'credit']) })),
  };
}

// The day before a 'YYYY-MM-DD' day, as text.
function gaDayBeforeText(day) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

// ── Transfers ────────────────────────────────────────────────────────────────────────────────────────────────────

// Money from one of the book's accounts to another (body: { book_id, from_account_id, to_account_id, amount_paise, transfer_on,
// narration, reference, client_key }): a CONTRA draft, the receiving account debited and the paying one credited, made through
// gaCreateTaxedDraft (balanced, ledgers checked, a double-click answered with the first draft by its save key). It is posted by the
// normal path. A transfer that would take cash below nothing, or a float past its limit, is warned about, never refused.
export async function gaCreateTransfer(qc, oc, input, actor) {
  const by = gaBankActor(actor);
  const b = input ?? {};
  const bookId = gaIdOf(b.book_id);
  if (bookId == null) throw gaBankBad('Say which book this transfer is for.', 'book_id');
  const fromId = gaIdOf(b.from_account_id);
  const toId = gaIdOf(b.to_account_id);
  if (fromId == null) throw gaBankBad('Say which account the money leaves.', 'from_account_id');
  if (toId == null) throw gaBankBad('Say which account the money goes to.', 'to_account_id');
  if (fromId === toId) throw gaBankBad('A transfer moves money between two different accounts.', 'to_account_id');
  const amount = gaBankPaise(b.amount_paise, 'amount_paise');
  const day = gaVoucherDate(b.transfer_on ?? b.voucher_date, 'transfer_on');
  const from = await gaAccountIn(qc, fromId, bookId);
  const to = await gaAccountIn(qc, toId, bookId);
  for (const a of [from, to]) {
    if (!a.active) throw gaBankBad(`${a.ledger_name} is switched off in Banking.`, a === from ? 'from_account_id' : 'to_account_id');
  }
  const narration = gaOptionalText(b.narration, 'narration', 2000) ?? `Transfer from ${from.ledger_name} to ${to.ledger_name}`;
  const reference = gaOptionalText(b.reference, 'reference', 255);
  const warnings = [];
  const fromAfter = (await gaLedgerBalance(qc, from.ledger_id, day)) - amount;
  if (fromAfter < 0 && from.kind === 'cash') {
    warnings.push({ kind: 'cash_below_zero', message: `${from.ledger_name} would hold ${gaFormatINR(fromAfter)} after this: cash cannot go below nothing. Check the date and the amount.` });
  } else if (fromAfter < 0) {
    warnings.push({ kind: 'overdrawn', message: `${from.ledger_name} would be overdrawn by ${gaFormatINR(-fromAfter)} in the books after this.` });
  }
  if (to.kind === 'cash' && to.float_limit != null) {
    const toAfter = (await gaLedgerBalance(qc, to.ledger_id, day)) + amount;
    if (toAfter > gaToPaise(to.float_limit)) {
      warnings.push({ kind: 'over_float', message: `${to.ledger_name} would hold ${gaFormatINR(toAfter)}, past its float limit of ${gaFormatINR(gaToPaise(to.float_limit))}.` });
    }
  }
  const voucher = await gaCreateTaxedDraft(qc, oc, {
    book_id: bookId, voucher_type: 'contra', voucher_date: day, narration, reference, client_key: b.client_key,
    lines: [
      { ledger_id: to.ledger_id, debit_paise: amount, credit_paise: 0 },
      { ledger_id: from.ledger_id, debit_paise: 0, credit_paise: amount },
    ],
  }, by);
  return { voucher, warnings: [...(voucher.warnings ?? []), ...warnings] };
}

// The book's transfers (contra vouchers, drafts and waiting ones included, discarded ones not) dated from `from` to `to`, each with the
// account it left and the one it reached (its credited and its debited bank or cash ledgers).
export async function gaListTransfers(bookId, { from = null, to = null } = {}) {
  const end = gaBankDay(to, 'to', 'The end of the period', plantDateStr());
  const start = from == null || from === '' ? null : gaBankDay(from, 'from', 'The start of the period');
  const rows = await q(
    `SELECT v.id, v.number, v.voucher_date, v.status, v.narration, v.reference, v.total, v.created_by, v.reversed_by_id, v.reversal_of_id,
            (SELECT string_agg(l.name, ', ' ORDER BY vl.line_no) FROM ga_voucher_lines vl JOIN ga_ledgers l ON l.id = vl.ledger_id
              WHERE vl.voucher_id = v.id AND vl.credit > 0) AS from_name,
            (SELECT string_agg(l.name, ', ' ORDER BY vl.line_no) FROM ga_voucher_lines vl JOIN ga_ledgers l ON l.id = vl.ledger_id
              WHERE vl.voucher_id = v.id AND vl.debit > 0) AS to_name,
            (SELECT a.id FROM ga_voucher_lines vl JOIN ga_bank_accounts a ON a.ledger_id = vl.ledger_id
              WHERE vl.voucher_id = v.id AND vl.credit > 0 ORDER BY vl.line_no LIMIT 1) AS from_account_id,
            (SELECT a.id FROM ga_voucher_lines vl JOIN ga_bank_accounts a ON a.ledger_id = vl.ledger_id
              WHERE vl.voucher_id = v.id AND vl.debit > 0 ORDER BY vl.line_no LIMIT 1) AS to_account_id
       FROM ga_vouchers v
      WHERE v.book_id = $1 AND v.voucher_type = 'contra' AND v.status <> 'discarded'
        AND ($2::text IS NULL OR v.voucher_date >= $2) AND v.voucher_date <= $3
      ORDER BY v.voucher_date DESC, v.id DESC LIMIT 1000`, [bookId, start, end]);
  return { from: start, to: end, transfers: rows.map(r => gaOut(r, ['total'])) };
}

// ── Statements ───────────────────────────────────────────────────────────────────────────────────────────────────

// One line of an upload, checked: the browser read it (lib banking.js gaStatementLines) and the server takes nothing on trust.
function gaCleanLine(raw, i) {
  const where = `Line ${i + 1}`;
  const at = `lines[${i}]`;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw gaBankBad(`${where} must be an object.`, at);
  const rowNo = raw.row_no == null ? i + 1 : raw.row_no;
  if (!Number.isSafeInteger(rowNo) || rowNo < 1) throw gaBankBad(`${where}: its row number is a whole number from 1.`, `${at}.row_no`);
  const txnDate = gaBankDay(raw.txn_date, `${at}.txn_date`, `${where}'s date`);
  const valueDate = raw.value_date == null || raw.value_date === '' ? null : gaBankDay(raw.value_date, `${at}.value_date`, `${where}'s value date`);
  const withdrawal = gaBankPaise(raw.withdrawal_paise ?? 0, `${at}.withdrawal_paise`, `${where}'s withdrawal`, { zero: true });
  const deposit = gaBankPaise(raw.deposit_paise ?? 0, `${at}.deposit_paise`, `${where}'s deposit`, { zero: true });
  if ((withdrawal > 0) === (deposit > 0)) {
    throw gaError(409, 'GA_BAD_LINE', `${where} (row ${rowNo}) needs a withdrawal or a deposit, not both and not neither.`, { field: at });
  }
  let balance = null;
  if (raw.balance_paise != null) {
    if (!Number.isSafeInteger(raw.balance_paise) || Math.abs(raw.balance_paise) >= GA_MAX_PAISE) {
      throw gaError(400, 'GA_BAD_AMOUNT', `${where}'s balance is a whole number of paise.`, { field: `${at}.balance_paise` });
    }
    balance = raw.balance_paise;
  }
  return {
    row_no: rowNo, txn_date: txnDate, value_date: valueDate,
    description: gaOptionalText(raw.description, `${at}.description`, GA_TEXT.description),
    reference: gaOptionalText(raw.reference, `${at}.reference`, GA_TEXT.reference),
    withdrawal_paise: withdrawal, deposit_paise: deposit, balance_paise: balance,
  };
}

// An upload, checked: { bookId, accountId, file_name, file_sha256, lines (each with its fingerprint), mapping, summary, clientKey }.
// A line's fingerprint is the SHA-256 of what it is (gaLineFingerprintText): the identical lines of one file are told apart by their
// place among themselves, so two charges of ₹590 on one day are two lines, and the same file a second time is the same fingerprints.
function gaCleanUpload(b) {
  const bookId = gaIdOf(b.book_id);
  if (bookId == null) throw gaBankBad('Say which book this statement is for.', 'book_id');
  const accountId = gaIdOf(b.bank_account_id);
  if (accountId == null) throw gaBankBad('Say which account this statement is of.', 'bank_account_id');
  if (!Array.isArray(b.lines) || !b.lines.length) throw gaBankBad('The statement has no lines to import.', 'lines');
  if (b.lines.length > GA_LINES_MAX) throw gaBankBad(`One upload takes ${GA_LINES_MAX.toLocaleString('en-IN')} lines at most: split the statement by month.`, 'lines');
  const sha = b.file_sha256 == null || b.file_sha256 === '' ? null : String(b.file_sha256).toLowerCase();
  if (sha != null && !/^[0-9a-f]{64}$/.test(sha)) throw gaBankBad("The file's hash is 64 hexadecimal digits.", 'file_sha256');
  if (b.mapping != null && (typeof b.mapping !== 'object' || Array.isArray(b.mapping))) throw gaBankBad('The mapping is an object.', 'mapping');
  const lines = b.lines.map(gaCleanLine);
  const seen = new Map();
  for (const line of lines) {
    const base = gaLineFingerprintText(accountId, line, '');
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    line.fingerprint = sha256(gaLineFingerprintText(accountId, line, n));
  }
  return {
    bookId, accountId, lines, sha, clientKey: gaClientKey(b.client_key),
    fileName: gaOptionalText(b.file_name, 'file_name', GA_TEXT.file_name) ?? 'statement',
    mapping: b.mapping ? gaSavedMappingOf(b.mapping) : null,
    saveMapping: b.save_mapping !== false && b.mapping != null,
    summary: gaStatementSummary(lines),
  };
}

// What an upload would do, written nowhere (POST …/bank-statements/check): which rows are new, which are already in the account's
// statements (and would be refused), whether this very file was imported before (into this account or another of the book), and
// which statements already cover part of its period.
export async function gaCheckStatement(input) {
  const u = gaCleanUpload(input ?? {});
  const account = await gaAccountIn(q, u.accountId, u.bookId, { kinds: ['bank', 'card', 'wallet'] });
  const known = new Set((await q('SELECT fingerprint FROM ga_bank_lines WHERE bank_account_id = $1 AND fingerprint = ANY($2::text[])',
    [account.id, u.lines.map(l => l.fingerprint)])).map(r => r.fingerprint));
  const sameFile = u.sha ? await q(
    `SELECT s.id, s.bank_account_id, l.name AS account_name, s.file_name, s.imported_by, s.created_at, s.line_count
       FROM ga_bank_statements s JOIN ga_bank_accounts a ON a.id = s.bank_account_id JOIN ga_ledgers l ON l.id = a.ledger_id
      WHERE s.book_id = $1 AND s.file_sha256 = $2 AND s.status <> 'discarded' ORDER BY s.id`, [u.bookId, u.sha]) : [];
  const overlapping = await q(
    `SELECT id, file_name, period_from, period_to, line_count, imported_by FROM ga_bank_statements
      WHERE bank_account_id = $1 AND status <> 'discarded' AND period_from <= $3 AND period_to >= $2 ORDER BY period_from, id`,
    [account.id, u.summary.from, u.summary.to]);
  return {
    account_id: account.id, summary: u.summary,
    new_rows: u.lines.filter(l => !known.has(l.fingerprint)).map(l => l.row_no),
    duplicate_rows: u.lines.filter(l => known.has(l.fingerprint)).map(l => l.row_no),
    same_file: sameFile, overlapping,
  };
}

// Import a statement (POST …/bank-statements, body: { book_id, bank_account_id, file_name, file_sha256, lines, mapping, save_mapping,
// client_key }). Under the account's lock: the statement, then every line whose fingerprint the account does not hold yet (INSERT … ON
// CONFLICT DO NOTHING, so two imports at once cannot both take a line); the lines already held are counted as duplicates and refused.
// A file whose every line is held already is refused whole (409 GA_EXISTS) and leaves nothing. The column mapping is kept on the
// account (unless save_mapping is false), so the bank's next statement reads itself. One audit row, source 'import'. A repeat of the
// save key by the same login answers with the statement the first made.
export async function gaImportStatement(qc, oc, input, actor) {
  const by = gaBankActor(actor);
  const u = gaCleanUpload(input ?? {});
  await gaBankLock(oc, u.accountId);
  if (u.clientKey) {
    const again = await oc('SELECT id, created_by_id, book_id FROM ga_bank_statements WHERE client_key = $1::uuid', [u.clientKey]);
    if (again) {
      if (again.created_by_id !== by.id || again.book_id !== u.bookId) throw gaError(409, 'GA_DUPLICATE_KEY');
      return { ...(await gaStatementView(again.id, qc)), existing: true };
    }
  }
  const account = await gaAccountIn(qc, u.accountId, u.bookId, { kinds: ['bank', 'card', 'wallet'] });
  if (!account.active) throw gaBankBad(`${account.ledger_name} is switched off in Banking.`, 'bank_account_id');
  const sameFile = u.sha ? await qc(
    `SELECT id, created_at, imported_by FROM ga_bank_statements WHERE book_id = $1 AND file_sha256 = $2 AND status <> 'discarded' ORDER BY id`,
    [u.bookId, u.sha]) : [];
  const statement = await oc(
    `INSERT INTO ga_bank_statements (book_id, bank_account_id, file_name, file_sha256, period_from, period_to, opening_balance, closing_balance,
                                     line_count, status, source, imported_by_id, imported_by, mapping, client_key, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7::numeric, $8::numeric, 0, 'imported', 'upload', $9, $10, $11::jsonb, $12::uuid, $9, $10)
     RETURNING id`,
    [u.bookId, account.id, u.fileName, u.sha, u.summary.from, u.summary.to,
      u.summary.opening_paise == null ? null : gaFromPaise(u.summary.opening_paise),
      u.summary.closing_paise == null ? null : gaFromPaise(u.summary.closing_paise),
      by.id, by.name, u.mapping == null ? null : JSON.stringify(u.mapping), u.clientKey]);
  const inserted = [];
  for (let at = 0; at < u.lines.length; at += 400) {
    const chunk = u.lines.slice(at, at + 400);
    const args = [u.bookId, statement.id, account.id, by.id, by.name];
    const tuples = chunk.map(l => {
      const base = args.length;
      args.push(l.txn_date, l.value_date, l.description, l.reference, gaFromPaise(l.withdrawal_paise), gaFromPaise(l.deposit_paise),
        l.balance_paise == null ? null : gaFromPaise(l.balance_paise), l.fingerprint, l.row_no);
      return `($1::int, $2::int, $3::int, $${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::numeric, $${base + 6}::numeric, `
        + `$${base + 7}::numeric, $${base + 8}, $${base + 9}::int, $4::int, $5::text)`;
    });
    inserted.push(...await qc(
      `INSERT INTO ga_bank_lines (book_id, statement_id, bank_account_id, txn_date, value_date, description, reference, debit, credit, balance,
                                  fingerprint, row_no, created_by_id, created_by)
       VALUES ${tuples.join(', ')}
       ON CONFLICT (bank_account_id, fingerprint) DO NOTHING RETURNING id, row_no`, args));
  }
  const duplicates = u.lines.length - inserted.length;
  if (!inserted.length) {
    throw gaError(409, 'GA_EXISTS', `Every line of ${u.fileName} is already in ${account.ledger_name}'s statements, so nothing was imported.`,
      { duplicate_count: duplicates });
  }
  await oc('UPDATE ga_bank_statements SET line_count = $2, duplicate_count = $3 WHERE id = $1', [statement.id, inserted.length, duplicates]);
  let mappingSaved = false;
  if (u.saveMapping && JSON.stringify(account.statement_mapping ?? null) !== JSON.stringify(u.mapping)) {
    await oc('UPDATE ga_bank_accounts SET statement_mapping = $2::jsonb, updated_by_id = $3, updated_by = $4, updated_at = now() WHERE id = $1',
      [account.id, JSON.stringify(u.mapping), by.id, by.name]);
    mappingSaved = true;
  }
  await gaAudit(qc, {
    bookId: u.bookId, entity: 'bank_statement', entityId: statement.id, action: 'import', userId: by.id, userName: by.name, source: 'import',
    after: {
      account_id: account.id, file_name: u.fileName, file_sha256: u.sha, period_from: u.summary.from, period_to: u.summary.to,
      lines: inserted.length, duplicates, mapping_saved: mappingSaved, same_file_as: sameFile.map(s => s.id),
    },
  });
  const view = await gaStatementView(statement.id, qc);
  const warnings = [];
  if (sameFile.length) warnings.push({ kind: 'same_file', message: `This file was imported before (statement ${sameFile.map(s => `#${s.id}`).join(', ')}).` });
  if (duplicates) warnings.push({ kind: 'duplicates', message: `${duplicates} line${duplicates === 1 ? ' was' : 's were'} already in the account's statements and ${duplicates === 1 ? 'was' : 'were'} not imported again.` });
  return { ...view, existing: false, warnings };
}

// One statement with its lines (each with how it stands: unmatched, matched, set aside, or with a voucher drafted from it). `run` is
// the pool's q unless a transaction hands its own.
export async function gaStatementView(statementId, run = q) {
  const id = gaIdOf(statementId);
  if (id == null) throw gaMissing();
  const s = (await run(
    `SELECT s.*, l.name AS account_name FROM ga_bank_statements s JOIN ga_bank_accounts a ON a.id = s.bank_account_id
       JOIN ga_ledgers l ON l.id = a.ledger_id WHERE s.id = $1`, [id]))[0];
  if (!s) throw gaMissing();
  const lines = await run(
    `SELECT bl.id, bl.row_no, bl.txn_date, bl.value_date, bl.description, bl.reference, bl.debit, bl.credit, bl.balance, bl.status,
            bl.ignore_reason, bl.ignored_by, bl.drafted_voucher_id, dv.status AS drafted_status, dv.number AS drafted_number,
            (SELECT m.set_key FROM ga_bank_matches m WHERE m.bank_line_id = bl.id AND m.status = 'active' LIMIT 1) AS set_key
       FROM ga_bank_lines bl LEFT JOIN ga_vouchers dv ON dv.id = bl.drafted_voucher_id
      WHERE bl.statement_id = $1 ORDER BY bl.row_no NULLS LAST, bl.id`, [id]);
  const { client_key, ...statement } = s;
  return { statement: gaOut(statement, ['opening_balance', 'closing_balance']), lines: lines.map(gaBankLineOut) };
}

export const gaBankLineOut = r => {
  const { debit, credit, balance, ...rest } = r;
  return { ...rest, withdrawal_paise: gaToPaise(debit), deposit_paise: gaToPaise(credit), balance_paise: balance == null ? null : gaToPaise(balance) };
};

// An account's statements, newest first.
export async function gaListStatements(accountId) {
  const account = await gaAccountRow(q, accountId);
  if (!account) throw gaMissing();
  const rows = await q(
    `SELECT s.id, s.file_name, s.file_sha256, s.period_from, s.period_to, s.opening_balance, s.closing_balance, s.line_count, s.duplicate_count,
            s.status, s.source, s.imported_by, s.created_at, s.discarded_by, s.discarded_at,
            (SELECT COUNT(*)::int FROM ga_bank_lines bl WHERE bl.statement_id = s.id AND bl.status = 'unmatched') AS unmatched
       FROM ga_bank_statements s WHERE s.bank_account_id = $1 ORDER BY s.period_to DESC NULLS LAST, s.id DESC`, [account.id]);
  return { account: gaAccountOut(account), statements: rows.map(r => gaOut(r, ['opening_balance', 'closing_balance'])) };
}

// Discard a statement imported by mistake (the wrong file, the wrong account): its lines are taken out, so the right file can come in.
// Refused while any of its lines is matched or was ever matched (undo the matches first; a line with a match history stays, with its
// history), and for a statement already discarded. The statement row stays, marked discarded, with who did it and why.
export async function gaDiscardStatement(qc, oc, statementId, { reason } = {}, actor) {
  const by = gaBankActor(actor);
  const id = gaIdOf(statementId);
  if (id == null) throw gaMissing();
  const seen = await oc('SELECT id, bank_account_id FROM ga_bank_statements WHERE id = $1', [id]);
  if (!seen) throw gaMissing();
  await gaBankLock(oc, seen.bank_account_id);
  const s = await oc('SELECT * FROM ga_bank_statements WHERE id = $1 FOR UPDATE', [id]);
  if (s.status === 'discarded') throw gaBankBad('That statement is discarded already.');
  const why = gaOptionalText(reason, 'reason', GA_TEXT.reason);
  if (!why) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why the statement is discarded.');
  const held = await oc(
    `SELECT COUNT(*)::int AS n FROM ga_bank_lines bl WHERE bl.statement_id = $1
        AND (bl.status = 'matched' OR EXISTS (SELECT 1 FROM ga_bank_matches m WHERE m.bank_line_id = bl.id))`, [id]);
  if (held.n) {
    throw gaError(409, 'GA_IN_USE', `${held.n} line${held.n === 1 ? ' of this statement is' : 's of this statement are'} matched, or were: undo the matches, or set the lines aside, instead.`);
  }
  const gone = await qc('DELETE FROM ga_bank_lines WHERE statement_id = $1 RETURNING id', [id]);
  await oc(`UPDATE ga_bank_statements SET status = 'discarded', discarded_by_id = $2, discarded_by = $3, discarded_at = now() WHERE id = $1`,
    [id, by.id, by.name]);
  await gaAudit(qc, {
    bookId: s.book_id, entity: 'bank_statement', entityId: id, action: 'discard', userId: by.id, userName: by.name, reason: why,
    before: { status: s.status, lines: gone.length }, after: { status: 'discarded' },
  });
  return { id, discarded: true, lines_removed: gone.length };
}

// ── Matching ─────────────────────────────────────────────────────────────────────────────────────────────────────

// An account's open items: its statement lines that are not matched (set-aside ones apart, flagged), and its book entries that the bank
// has not passed (no active match, no clearance by hand), the opening and the pairs a reversal cancelled left out. `run` is q or qc.
async function gaOpenItems(run, account, { limit = GA_OPEN_MAX } = {}) {
  const lines = await run(
    `SELECT bl.id, bl.statement_id, bl.row_no, bl.txn_date, bl.value_date, bl.description, bl.reference, bl.debit, bl.credit, bl.balance,
            bl.status, bl.ignore_reason, bl.ignored_by, bl.drafted_voucher_id, dv.status AS drafted_status, dv.number AS drafted_number
       FROM ga_bank_lines bl LEFT JOIN ga_vouchers dv ON dv.id = bl.drafted_voucher_id
      WHERE bl.bank_account_id = $1 AND bl.status IN ('unmatched', 'ignored')
      ORDER BY bl.txn_date, bl.id LIMIT ${limit + 1}`, [account.id]);
  const entries = await run(gaEntrySql(`vl.ledger_id = $1 AND v.status = 'posted'
        AND NOT EXISTS (SELECT 1 FROM ga_bank_matches m WHERE m.voucher_id = vl.voucher_id AND m.line_no = vl.line_no AND m.status = 'active')
        AND NOT EXISTS (SELECT 1 FROM ga_bank_clearances c WHERE c.voucher_id = vl.voucher_id AND c.line_no = vl.line_no AND c.status = 'active')
      ORDER BY v.voucher_date, v.id, vl.line_no LIMIT ${limit + 1}`, { asOnParam: "'9999-12-31'", accountParam: '$2' }), [account.ledger_id, account.id]);
  const shownEntries = entries.slice(0, limit).map(gaEntryOut).filter(e => !e.is_opening && !e.cancelled_pair);
  return {
    lines: lines.slice(0, limit).map(gaBankLineOut),
    entries: shownEntries,
    truncated: lines.length > limit || entries.length > limit,
  };
}

// The matching screen of an account (Statements & matching): the open statement lines and book entries, the suggestions for them
// (Alt+S), and, from `from` to `to` (F5, "view reconciled"), the match sets and the clearances by hand made in that period. A pool read.
export async function gaMatchingView(accountId, { from = null, to = null } = {}) {
  const account = await gaAccountRow(q, accountId);
  if (!account) throw gaMissing();
  if (account.kind === 'cash') throw gaBankBad(`${account.ledger_name} is cash: cash has no bank statement to match. Count it instead.`, 'account');
  const end = gaBankDay(to, 'to', 'The end of the period', plantDateStr());
  const start = from == null || from === '' ? gaDayBeforeText(gaDayBeforeText(end).slice(0, 8) + '01').slice(0, 8) + '01' : gaBankDay(from, 'from', 'The start of the period');
  const open = await gaOpenItems(q, account);
  const unmatched = open.lines.filter(l => l.status === 'unmatched');
  const suggestions = gaSuggestMatches(unmatched, open.entries);
  const setRows = await q(
    `SELECT m.id, m.set_key, m.method, m.made_by, m.made_at, m.amount, m.bank_line_id, m.voucher_id, m.line_no,
            bl.txn_date, bl.description, bl.reference, bl.debit AS withdrawal, bl.credit AS deposit,
            v.number, v.voucher_date, v.narration
       FROM ga_bank_matches m JOIN ga_bank_lines bl ON bl.id = m.bank_line_id JOIN ga_vouchers v ON v.id = m.voucher_id
      WHERE bl.bank_account_id = $1 AND m.status = 'active' AND bl.txn_date >= $2 AND bl.txn_date <= $3
      ORDER BY bl.txn_date, m.set_key, m.id`, [account.id, start, end]);
  const sets = new Map();
  for (const r of setRows) {
    const set = sets.get(r.set_key) ?? { set_key: r.set_key, method: r.method, made_by: r.made_by, made_at: r.made_at, lines: new Map(), entries: new Map() };
    set.lines.set(r.bank_line_id, { id: r.bank_line_id, txn_date: r.txn_date, description: r.description, reference: r.reference,
      withdrawal_paise: gaToPaise(r.withdrawal), deposit_paise: gaToPaise(r.deposit) });
    set.entries.set(`${r.voucher_id}:${r.line_no}`, { voucher_id: r.voucher_id, line_no: r.line_no, number: r.number, voucher_date: r.voucher_date, narration: r.narration });
    sets.set(r.set_key, set);
  }
  const clearances = await q(
    `SELECT c.id, c.voucher_id, c.line_no, c.bank_on, c.reason, c.made_by, c.made_at, v.number, v.voucher_date, vl.debit, vl.credit
       FROM ga_bank_clearances c JOIN ga_vouchers v ON v.id = c.voucher_id
       JOIN ga_voucher_lines vl ON vl.voucher_id = c.voucher_id AND vl.line_no = c.line_no
      WHERE c.bank_account_id = $1 AND c.status = 'active' AND c.bank_on >= $2 AND c.bank_on <= $3 ORDER BY c.bank_on, c.id`,
    [account.id, start, end]);
  return {
    account: gaAccountOut(account), from: start, to: end,
    lines: open.lines, entries: open.entries, suggestions, truncated: open.truncated,
    sets: [...sets.values()].map(s => {
      const lines = [...s.lines.values()];
      return { ...s, lines, entries: [...s.entries.values()], amount_paise: lines.reduce((t, l) => t + l.withdrawal_paise + l.deposit_paise, 0) };
    }),
    clearances: clearances.map(c => gaOut(c, ['debit', 'credit'])),
    counts: {
      unmatched: unmatched.length, ignored: open.lines.length - unmatched.length, uncleared: open.entries.length,
      exact: suggestions.filter(s => s.confidence === 'exact').length,
    },
  };
}

// The statement lines a write names, locked, each the account's: `lines` in id order, or a refusal naming the first that is not.
async function gaLockLines(qc, account, lineIds) {
  const ids = [...new Set(lineIds)];
  const rows = await qc(
    `SELECT id, bank_account_id, book_id, statement_id, row_no, txn_date, description, reference, debit, credit, status, drafted_voucher_id
       FROM ga_bank_lines WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE`, [ids]);
  const found = new Map(rows.map(r => [r.id, r]));
  for (const id of ids) {
    const r = found.get(id);
    if (!r || r.bank_account_id !== account.id) throw gaError(409, 'GA_WRONG_BOOK', "A statement line picked isn't one of this account's.", { field: 'bank_line_ids' });
  }
  return rows.map(gaBankLineOut);
}

// The book entries a write names, each a posted line of the account's ledger (and not the opening): in the order asked, or a refusal.
async function gaEntriesOf(qc, account, wanted) {
  const vids = wanted.map(e => e.voucher_id);
  const nos = wanted.map(e => e.line_no);
  const rows = await qc(gaEntrySql(`vl.ledger_id = $1 AND v.status = 'posted' AND (vl.voucher_id, vl.line_no) IN (SELECT * FROM unnest($3::int[], $4::smallint[]))`,
    { asOnParam: "'9999-12-31'", accountParam: '$2' }), [account.ledger_id, account.id, vids, nos]);
  const found = new Map(rows.map(r => [`${r.voucher_id}:${r.line_no}`, gaEntryOut(r)]));
  const statuses = new Map((await qc('SELECT id, status, number FROM ga_vouchers WHERE id = ANY($1::int[])', [vids])).map(v => [v.id, v]));
  return wanted.map(w => {
    const e = found.get(`${w.voucher_id}:${w.line_no}`);
    if (!e) {
      const v = statuses.get(w.voucher_id);
      if (v && v.status !== 'posted') {
        throw gaError(409, 'GA_NOT_POSTED', `Voucher ${v.number ?? `#${w.voucher_id}`} is ${v.status === 'draft' ? 'still a draft' : v.status === 'submitted' ? 'waiting for an Approver' : v.status}: only a posted voucher is in the books, and only it can be matched.`);
      }
      throw gaError(409, 'GA_WRONG_BOOK', `Voucher #${w.voucher_id} line ${w.line_no} isn't an entry of ${account.ledger_name}.`, { field: 'entries' });
    }
    if (e.is_opening) throw gaBankBad("The opening balance is brought forward: it is not an entry to match.", 'entries');
    return e;
  });
}

// What a write names as entries: [{ voucher_id, line_no }], each once, at most GA_SET_MAX.
function gaEntryRefs(value, field = 'entries') {
  if (!Array.isArray(value) || !value.length || value.length > GA_SET_MAX) throw gaBankBad(`Pick one to ${GA_SET_MAX} book entries.`, field);
  const refs = value.map(e => {
    const voucherId = e && typeof e === 'object' ? gaIdOf(e.voucher_id) : null;
    const lineNo = e && typeof e === 'object' && Number.isInteger(e.line_no) && e.line_no >= 1 && e.line_no <= 32767 ? e.line_no : null;
    if (voucherId == null || lineNo == null) throw gaBankBad('A book entry is { voucher_id, line_no }.', field);
    return { voucher_id: voucherId, line_no: lineNo };
  });
  if (new Set(refs.map(r => `${r.voucher_id}:${r.line_no}`)).size !== refs.length) throw gaBankBad('Each book entry is picked once.', field);
  return refs;
}
function gaLineRefs(value, field = 'bank_line_ids') {
  if (!Array.isArray(value) || !value.length || value.length > GA_SET_MAX) throw gaBankBad(`Pick one to ${GA_SET_MAX} statement lines.`, field);
  const ids = value.map(gaIdOf);
  if (ids.some(id => id == null)) throw gaBankBad('The statement lines are a list of line ids.', field);
  if (new Set(ids).size !== ids.length) throw gaBankBad('Each statement line is picked once.', field);
  return ids;
}

// Confirm one match set under a lock the caller holds: the lines and entries are checked (each open, all on one side, totals equal to
// the paisa, one line to several entries or several lines to one entry), the rows written with one set key, the lines marked matched,
// and one audit row. `method`: 'auto' (a suggestion confirmed), 'manual' (picked by hand), or 'created' when the entry's voucher was made
// from these very lines. Answers the set.
async function gaInsertMatchSet(qc, oc, account, lineIds, entryRefs, method, by) {
  const lines = await gaLockLines(qc, account, lineIds);
  for (const l of lines) {
    if (l.status === 'matched') throw gaError(409, 'GA_EXISTS', `The statement line of ${l.txn_date} (${gaFormatINR(l.deposit_paise || l.withdrawal_paise)}) is matched already: undo that match first (Alt+F8).`);
    if (l.status === 'ignored') throw gaBankBad(`The statement line of ${l.txn_date} is set aside: bring it back before matching it.`, 'bank_line_ids');
  }
  const entries = await gaEntriesOf(qc, account, entryRefs);
  for (const e of entries) {
    if (e.set_key) throw gaError(409, 'GA_EXISTS', `${e.number} is matched already: undo that match first (Alt+F8).`);
    if (e.clearance_id) throw gaError(409, 'GA_EXISTS', `${e.number} was cleared by hand on ${e.cleared_on}: undo that first.`);
  }
  const problem = gaMatchProblem(lines, entries);
  if (problem) throw gaError(409, 'GA_BAD_INPUT', problem);
  const drafted = lines.every(l => l.drafted_voucher_id != null && entries.every(e => e.voucher_id === l.drafted_voucher_id));
  const how = drafted ? 'created' : method;
  const setKey = randomUUID();
  const pairs = lines.length === 1
    ? entries.map(e => ({ line: lines[0], entry: e, amount: e.debit_paise || e.credit_paise }))
    : lines.map(l => ({ line: l, entry: entries[0], amount: l.deposit_paise || l.withdrawal_paise }));
  const args = [account.book_id, how, by.id, by.name, setKey];
  const tuples = pairs.map(p => {
    const at = args.length;
    args.push(p.line.id, p.entry.voucher_id, p.entry.line_no, gaFromPaise(p.amount));
    return `($1::int, $${at + 1}::int, $${at + 2}::int, $${at + 3}::smallint, $${at + 4}::numeric, $2::text, 'active', $3::int, $4::text, $5::uuid, $3::int, $4::text)`;
  });
  const made = await qc(
    `INSERT INTO ga_bank_matches (book_id, bank_line_id, voucher_id, line_no, amount, method, status, made_by_id, made_by, set_key, created_by_id, created_by)
     VALUES ${tuples.join(', ')} RETURNING id`, args);
  await qc(`UPDATE ga_bank_lines SET status = 'matched' WHERE id = ANY($1::int[])`, [lines.map(l => l.id)]);
  const amount = lines.reduce((s, l) => s + l.deposit_paise + l.withdrawal_paise, 0);
  const warnings = [];
  const gap = Math.max(...lines.flatMap(l => entries.map(e => Math.abs(Date.parse(l.txn_date) - Date.parse(e.voucher_date)) / 86400000)));
  if (gap > 10) warnings.push({ kind: 'far_apart', message: `The bank and the books are ${Math.round(gap)} days apart on this match.` });
  await gaAudit(qc, {
    bookId: account.book_id, entity: 'bank_match', entityId: made[0].id, action: 'match', userId: by.id, userName: by.name,
    after: {
      set_key: setKey, method: how, account_id: account.id, amount_paise: amount,
      lines: lines.map(l => ({ id: l.id, txn_date: l.txn_date, amount_paise: l.deposit_paise || l.withdrawal_paise })),
      entries: entries.map(e => ({ voucher_id: e.voucher_id, line_no: e.line_no, number: e.number })),
    },
  });
  return { set_key: setKey, method: how, amount_paise: amount, bank_line_ids: lines.map(l => l.id), entries: entries.map(e => ({ voucher_id: e.voucher_id, line_no: e.line_no, number: e.number })), warnings };
}

// Confirm a match (F8; body: { bank_account_id, bank_line_ids, entries: [{ voucher_id, line_no }], method }). See gaInsertMatchSet.
export async function gaConfirmMatch(qc, oc, input, actor) {
  const by = gaBankActor(actor);
  const b = input ?? {};
  const accountId = gaIdOf(b.bank_account_id);
  if (accountId == null) throw gaBankBad('Say which account this match is on.', 'bank_account_id');
  const lineIds = gaLineRefs(b.bank_line_ids);
  const entries = gaEntryRefs(b.entries);
  const method = b.method == null ? 'manual' : b.method;
  if (!['auto', 'manual'].includes(method)) throw gaBankBad('A match is confirmed from a suggestion (auto) or picked by hand (manual).', 'method');
  await gaBankLock(oc, accountId);
  const account = await gaAccountIn(qc, accountId, gaIdOf(b.book_id) ?? null, { kinds: ['bank', 'card', 'wallet'] });
  return gaInsertMatchSet(qc, oc, account, lineIds, entries, method, by);
}

// Confirm every exact suggestion of an account at once (F8 on the potential matches): the suggestions are worked out again here, under
// the lock, from what the account holds now, and each exact one is confirmed as 'auto' (or 'created'). Answers { confirmed, sets }.
export async function gaConfirmExactMatches(qc, oc, input, actor) {
  const by = gaBankActor(actor);
  const b = input ?? {};
  const accountId = gaIdOf(b.bank_account_id);
  if (accountId == null) throw gaBankBad('Say which account to match.', 'bank_account_id');
  await gaBankLock(oc, accountId);
  const account = await gaAccountIn(qc, accountId, gaIdOf(b.book_id) ?? null, { kinds: ['bank', 'card', 'wallet'] });
  const open = await gaOpenItems(qc, account);
  const exact = gaSuggestMatches(open.lines.filter(l => l.status === 'unmatched'), open.entries).filter(s => s.confidence === 'exact');
  const sets = [];
  for (const s of exact) sets.push(await gaInsertMatchSet(qc, oc, account, s.bank_line_ids, s.entries, 'auto', by));
  return { confirmed: sets.length, sets };
}

// Completed reconciliations that counted something dated from `day` on: undoing it means they no longer hold.
async function gaReconsTouched(run, accountId, day) {
  return run(`SELECT id, as_on FROM ga_bank_recons WHERE bank_account_id = $1 AND status = 'completed' AND as_on >= $2 ORDER BY as_on`, [accountId, day]);
}

// Undo a match set (Alt+F8; body: { reason }): every row of the set undone, with who and why, and its statement lines open again. A
// completed reconciliation that counted it is not changed (it never is) and the answer says it no longer holds.
export async function gaUndoMatch(qc, oc, setKey, { reason } = {}, actor) {
  const by = gaBankActor(actor);
  const key = gaUuidOf(setKey);
  if (!key) throw gaMissing();
  const seen = await oc(
    `SELECT bl.bank_account_id, m.book_id FROM ga_bank_matches m JOIN ga_bank_lines bl ON bl.id = m.bank_line_id WHERE m.set_key = $1::uuid LIMIT 1`, [key]);
  if (!seen) throw gaMissing();
  await gaBankLock(oc, seen.bank_account_id);
  const rows = await qc(`SELECT id, bank_line_id, voucher_id, line_no, amount, method FROM ga_bank_matches
                           WHERE set_key = $1::uuid AND status = 'active' ORDER BY id FOR UPDATE`, [key]);
  if (!rows.length) throw gaBankBad('That match was undone already.');
  const why = gaOptionalText(reason, 'reason', GA_TEXT.reason);
  await qc(`UPDATE ga_bank_matches SET status = 'undone', undone_by_id = $2, undone_by = $3, undone_at = now(), undo_reason = $4
             WHERE set_key = $1::uuid AND status = 'active'`, [key, by.id, by.name, why]);
  const lineIds = [...new Set(rows.map(r => r.bank_line_id))];
  await qc(`UPDATE ga_bank_lines SET status = 'unmatched' WHERE id = ANY($1::int[]) AND status = 'matched'`, [lineIds]);
  const firstDay = (await oc(`SELECT LEAST((SELECT MIN(txn_date) FROM ga_bank_lines WHERE id = ANY($1::int[])),
                                         (SELECT MIN(voucher_date) FROM ga_vouchers WHERE id = ANY($2::int[]))) AS day`,
  [lineIds, rows.map(r => r.voucher_id)])).day;
  const touched = await gaReconsTouched(qc, seen.bank_account_id, firstDay);
  await gaAudit(qc, {
    bookId: seen.book_id, entity: 'bank_match', entityId: rows[0].id, action: 'unmatch', userId: by.id, userName: by.name, reason: why,
    before: { set_key: key, rows: rows.map(r => ({ bank_line_id: r.bank_line_id, voucher_id: r.voucher_id, line_no: r.line_no, amount_paise: gaToPaise(r.amount), method: r.method })) },
  });
  return {
    set_key: key, undone: rows.length, bank_line_ids: lineIds,
    warnings: touched.map(t => ({ kind: 'recon_no_longer_holds', recon_id: t.id, message: `The reconciliation completed as on ${t.as_on} counted this match, so it no longer holds: complete it again.` })),
  };
}

// Set a statement line aside (body: { reason }, required): one that is no entry of ours (a bank's own reversal pair, say). It is kept,
// out of the matching and out of the reconciliation's "not in the books", and the reconciliation lists it apart.
export async function gaIgnoreLine(qc, oc, lineId, { reason } = {}, actor) {
  const by = gaBankActor(actor);
  const id = gaIdOf(lineId);
  if (id == null) throw gaMissing();
  const seen = await oc('SELECT bank_account_id, book_id FROM ga_bank_lines WHERE id = $1', [id]);
  if (!seen) throw gaMissing();
  await gaBankLock(oc, seen.bank_account_id);
  const line = await oc('SELECT id, status, txn_date, description FROM ga_bank_lines WHERE id = $1 FOR UPDATE', [id]);
  if (line.status !== 'unmatched') throw gaBankBad(line.status === 'matched' ? 'That line is matched: undo the match first.' : 'That line is set aside already.');
  const why = gaOptionalText(reason, 'reason', GA_TEXT.reason);
  if (!why) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why the line is set aside: the reconciliation shows it.');
  await oc(`UPDATE ga_bank_lines SET status = 'ignored', ignore_reason = $2, ignored_by_id = $3, ignored_by = $4, ignored_at = now() WHERE id = $1`,
    [id, why, by.id, by.name]);
  await gaAudit(qc, { bookId: seen.book_id, entity: 'bank_line', entityId: id, action: 'ignore', userId: by.id, userName: by.name, reason: why,
    before: { status: 'unmatched' }, after: { status: 'ignored' } });
  return { id, status: 'ignored' };
}

// Bring a set-aside line back into the matching.
export async function gaRestoreLine(qc, oc, lineId, actor) {
  const by = gaBankActor(actor);
  const id = gaIdOf(lineId);
  if (id == null) throw gaMissing();
  const seen = await oc('SELECT bank_account_id, book_id FROM ga_bank_lines WHERE id = $1', [id]);
  if (!seen) throw gaMissing();
  await gaBankLock(oc, seen.bank_account_id);
  const line = await oc('SELECT id, status, ignore_reason FROM ga_bank_lines WHERE id = $1 FOR UPDATE', [id]);
  if (line.status !== 'ignored') throw gaBankBad('That line is not set aside.');
  await oc(`UPDATE ga_bank_lines SET status = 'unmatched', ignore_reason = NULL, ignored_by_id = NULL, ignored_by = NULL, ignored_at = NULL WHERE id = $1`, [id]);
  await gaAudit(qc, { bookId: seen.book_id, entity: 'bank_line', entityId: id, action: 'restore', userId: by.id, userName: by.name,
    before: { status: 'ignored', reason: line.ignore_reason }, after: { status: 'unmatched' } });
  return { id, status: 'unmatched' };
}

// Clear book entries by hand with the day the bank passed each (Alt+R, Tally's manual reconciliation; body: { bank_account_id, entries:
// [{ voucher_id, line_no, bank_on }], reason }): for an entry the bank passed before the first statement was imported, say. Each entry
// must be open (no match, no clearance). One audit row for the lot.
export async function gaClearEntries(qc, oc, input, actor) {
  const by = gaBankActor(actor);
  const b = input ?? {};
  const accountId = gaIdOf(b.bank_account_id);
  if (accountId == null) throw gaBankBad('Say which account these entries are on.', 'bank_account_id');
  const refs = gaEntryRefs(b.entries);
  const days = b.entries.map((e, i) => gaBankDay(e.bank_on, `entries[${i}].bank_on`, `Entry ${i + 1}'s bank date`));
  const why = gaOptionalText(b.reason, 'reason', GA_TEXT.reason) ?? 'Cleared by hand';
  await gaBankLock(oc, accountId);
  const account = await gaAccountIn(qc, accountId, gaIdOf(b.book_id) ?? null, { kinds: ['bank', 'card', 'wallet'] });
  const entries = await gaEntriesOf(qc, account, refs);
  entries.forEach(e => {
    if (e.set_key) throw gaError(409, 'GA_EXISTS', `${e.number} is matched to the statement already.`);
    if (e.clearance_id) throw gaError(409, 'GA_EXISTS', `${e.number} is cleared by hand already, on ${e.cleared_on}.`);
  });
  const made = [];
  for (const [i, e] of entries.entries()) {
    made.push(await oc(
      `INSERT INTO ga_bank_clearances (book_id, bank_account_id, voucher_id, line_no, bank_on, reason, made_by_id, made_by, created_by_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $7, $8) RETURNING id, voucher_id, line_no, bank_on`,
      [account.book_id, account.id, e.voucher_id, e.line_no, days[i], why, by.id, by.name]));
  }
  await gaAudit(qc, { bookId: account.book_id, entity: 'bank_clearance', entityId: made[0].id, action: 'clear', userId: by.id, userName: by.name,
    reason: why, after: { account_id: account.id, entries: made.map((m, i) => ({ ...m, number: entries[i].number })) } });
  return { cleared: made };
}

// Undo a clearance by hand (body: { reason }).
export async function gaUndoClearance(qc, oc, clearanceId, { reason } = {}, actor) {
  const by = gaBankActor(actor);
  const id = gaIdOf(clearanceId);
  if (id == null) throw gaMissing();
  const seen = await oc('SELECT bank_account_id, book_id FROM ga_bank_clearances WHERE id = $1', [id]);
  if (!seen) throw gaMissing();
  await gaBankLock(oc, seen.bank_account_id);
  const c = await oc('SELECT id, status, voucher_id, line_no, bank_on FROM ga_bank_clearances WHERE id = $1 FOR UPDATE', [id]);
  if (c.status !== 'active') throw gaBankBad('That clearance was undone already.');
  const why = gaOptionalText(reason, 'reason', GA_TEXT.reason);
  await oc(`UPDATE ga_bank_clearances SET status = 'undone', undone_by_id = $2, undone_by = $3, undone_at = now(), undo_reason = $4 WHERE id = $1`,
    [id, by.id, by.name, why]);
  const touched = await gaReconsTouched(qc, seen.bank_account_id, c.bank_on);
  await gaAudit(qc, { bookId: seen.book_id, entity: 'bank_clearance', entityId: id, action: 'unclear', userId: by.id, userName: by.name, reason: why,
    before: { voucher_id: c.voucher_id, line_no: c.line_no, bank_on: c.bank_on } });
  return { id, undone: true, warnings: touched.map(t => ({ kind: 'recon_no_longer_holds', recon_id: t.id, message: `The reconciliation completed as on ${t.as_on} counted this, so it no longer holds.` })) };
}

// A voucher draft from statement lines that are in no voucher yet: bank charges, interest, a customer's direct deposit (body:
// { bank_account_id, bank_line_ids, ledger_id, mode: 'each' | 'consolidated', narration, dims, client_key }). The other side is
// `ledger_id`: a payment for a withdrawal, a receipt for a deposit, a contra when it is another bank or cash ledger; a party's ledger
// brings { mode: 'auto' } as the allocation plan (the receivables and payables part settles its bills when it posts). 'each' (F7) makes
// one draft per line, dated the line's day; 'consolidated' (Alt+F7) one draft for them all, dated the last of their days, the bank line
// for the total and a line of the other side per statement line, its words as the line's narration. Each line remembers its draft
// (drafted_voucher_id), so it is drafted once while the draft lives; once posted, the draft is the line's exact match. The draft is
// SUBMITTED by the normal path (the screen offers it), never here. Answers { vouchers, warnings }.
export async function gaDraftFromLines(qc, oc, input, actor) {
  const by = gaBankActor(actor);
  const b = input ?? {};
  const accountId = gaIdOf(b.bank_account_id);
  if (accountId == null) throw gaBankBad('Say which account these lines are of.', 'bank_account_id');
  const lineIds = gaLineRefs(b.bank_line_ids);
  const mode = b.mode == null ? (lineIds.length === 1 ? 'each' : 'consolidated') : b.mode;
  if (!['each', 'consolidated'].includes(mode)) throw gaBankBad('Make one voucher for each line, or one for them all.', 'mode');
  const ledgerId = gaIdOf(b.ledger_id);
  if (ledgerId == null) throw gaBankBad('Pick the ledger on the other side (bank charges, interest, the party…).', 'ledger_id');
  await gaBankLock(oc, accountId);
  const account = await gaAccountIn(qc, accountId, gaIdOf(b.book_id) ?? null, { kinds: ['bank', 'card', 'wallet'] });
  const lines = await gaLockLines(qc, account, lineIds);
  const drafted = lines.filter(l => l.drafted_voucher_id != null);
  if (drafted.length) {
    const live = await qc(`SELECT id, number, status, created_by FROM ga_vouchers WHERE id = ANY($1::int[])
                             AND status IN ('draft', 'submitted', 'posted') AND reversed_by_id IS NULL`, [drafted.map(l => l.drafted_voucher_id)]);
    if (live.length) {
      const v = live[0];
      throw gaError(409, 'GA_EXISTS', `A voucher was made from that line already (${v.number ?? `a ${v.status === 'draft' ? 'draft' : 'voucher waiting for approval'} by ${v.created_by}`}): `
        + 'submit it, or discard it to make another.');
    }
  }
  for (const l of lines) {
    if (l.status !== 'unmatched') throw gaBankBad(`The line of ${l.txn_date} is ${l.status === 'matched' ? 'matched already' : 'set aside'}: a voucher is made only from an open line.`, 'bank_line_ids');
  }
  if (mode === 'consolidated' && new Set(lines.map(l => (l.deposit_paise > 0 ? 'in' : 'out'))).size > 1) {
    throw gaBankBad('One voucher for several lines takes deposits only, or withdrawals only.', 'bank_line_ids');
  }
  const ledger = await oc('SELECT id, name, group_id, active, manual_entry, party_type FROM ga_ledgers WHERE id = $1 AND book_id = $2', [ledgerId, account.book_id]);
  if (!ledger) throw gaError(409, 'GA_WRONG_BOOK', "That ledger isn't one of this book's ledgers.", { field: 'ledger_id' });
  if (!ledger.active) throw gaError(409, 'GA_LEDGER_INACTIVE', `${ledger.name} is switched off and takes no new postings.`);
  if (!ledger.manual_entry) throw gaError(409, 'GA_SYSTEM_LEDGER', `${ledger.name} is kept for system entries only.`);
  if (ledger.id === account.ledger_id) throw gaBankBad('The other side is another ledger than the account itself.', 'ledger_id');
  const kinds = await gaGroupKinds(qc, account.book_id);
  const contra = kinds.get(ledger.group_id)?.is_bank_cash === true;
  const party = !contra && gaIsPartyLedger(ledger, kinds);
  const narration = gaOptionalText(b.narration, 'narration', 2000);
  const dims = b.dims ?? undefined;
  const groups = mode === 'each' ? lines.map(l => [l]) : [lines];
  const vouchers = [];
  const warnings = [];
  for (const group of groups) {
    const into = group[0].deposit_paise > 0;
    const total = group.reduce((s, l) => s + l.deposit_paise + l.withdrawal_paise, 0);
    const day = group.map(l => l.txn_date).sort()[group.length - 1];
    const words = group.map(l => l.description).filter(Boolean);
    const other = group.map(l => ({
      ledger_id: ledger.id, debit_paise: into ? 0 : l.withdrawal_paise, credit_paise: into ? l.deposit_paise : 0,
      narration: group.length > 1 ? (l.description ?? null) : null, ...(dims ? { dims } : {}),
    }));
    const bankLine = { ledger_id: account.ledger_id, debit_paise: into ? total : 0, credit_paise: into ? 0 : total };
    const single = group.length === 1;
    const voucher = await gaCreateTaxedDraft(qc, oc, {
      book_id: account.book_id, voucher_type: contra ? 'contra' : into ? 'receipt' : 'payment', voucher_date: day,
      narration: narration ?? (single ? (words[0] ?? 'From the bank statement') : `${group.length} statement lines: ${words.join('; ')}`.slice(0, 2000)),
      reference: single ? group[0].reference : null,
      lines: into ? [bankLine, ...other] : [...other, bankLine],
      party_ledger_id: party ? ledger.id : null, allocation_plan: party ? { mode: 'auto' } : null,
      source_type: single ? 'bank_line' : 'bank_lines', ...(single ? { source_id: group[0].id } : { source_key: `${account.id}:${group.map(l => l.id).join(',')}` }),
      client_key: groups.length === 1 ? b.client_key : undefined,
    }, by);
    await qc('UPDATE ga_bank_lines SET drafted_voucher_id = $2 WHERE id = ANY($1::int[])', [group.map(l => l.id), voucher.id]);
    await gaAudit(qc, {
      bookId: account.book_id, entity: 'bank_line', entityId: group[0].id, action: 'draft_voucher', userId: by.id, userName: by.name,
      after: { voucher_id: voucher.id, mode, bank_line_ids: group.map(l => l.id), ledger_id: ledger.id, amount_paise: total },
    });
    vouchers.push(voucher);
    warnings.push(...(voucher.warnings ?? []));
  }
  return { vouchers, warnings };
}

// ── Reconciliation ───────────────────────────────────────────────────────────────────────────────────────────────

// An account's reconciliation as on a day, read with `run` (q for the screen, the transaction's qc to complete it):
//   book balance          the ledger's posted balance as on the day, the opening included
//   uncleared             the account's entries dated on or before the day that the bank had not passed by then: no clearance by hand
//                         dated by then, and no match whose every line and entry is dated by then (a set only part-done by the day
//                         leaves its parts dated by then on both lists, which nets to what is still open). The opening is brought
//                         forward, never an item; a reversed pair that the bank never saw cancels out and is left out.
//   bank_only             the statement lines dated on or before the day not matched by then (unmatched, or in a set not done by then)
//   ignored               the lines set aside, dated by then: listed, never counted (their effect, if any, stays in the difference)
//   statement balance     `statement_balance_paise` as typed, else the balance of the account's last statement line dated by then
// and the figures of gaBrsFigures (the difference is what is left to find).
export async function gaReconciliation(run, accountId, { as_on = null, statement_balance_paise = null } = {}) {
  const account = await gaAccountRow(run, accountId);
  if (!account) throw gaMissing();
  if (account.kind === 'cash') throw gaBankBad(`${account.ledger_name} is cash: it is counted, not reconciled with a statement.`, 'account');
  const day = gaBankDay(as_on, 'as_on', 'The day', plantDateStr());
  const typed = statement_balance_paise == null || statement_balance_paise === '' ? null : statement_balance_paise;
  if (typed != null && (!Number.isSafeInteger(typed) || Math.abs(typed) >= GA_MAX_PAISE)) {
    throw gaError(400, 'GA_BAD_AMOUNT', "The statement's balance is a whole number of paise.", { field: 'statement_balance_paise' });
  }
  const book = await gaLedgerBalance(run, account.ledger_id, day);
  const openSets = (await run(
    `SELECT m.set_key FROM ga_bank_matches m JOIN ga_bank_lines bl ON bl.id = m.bank_line_id JOIN ga_vouchers v ON v.id = m.voucher_id
      WHERE bl.bank_account_id = $1 AND m.status = 'active' GROUP BY m.set_key
     HAVING MAX(bl.txn_date) > $2 OR MAX(v.voucher_date) > $2`, [account.id, day])).map(r => r.set_key);
  const uncleared = (await run(gaEntrySql(`vl.ledger_id = $1 AND v.status = 'posted' AND v.voucher_date <= $3
        AND NOT EXISTS (SELECT 1 FROM ga_bank_matches m WHERE m.voucher_id = vl.voucher_id AND m.line_no = vl.line_no AND m.status = 'active'
                         AND NOT (m.set_key = ANY($4::uuid[])))
        AND NOT EXISTS (SELECT 1 FROM ga_bank_clearances c WHERE c.voucher_id = vl.voucher_id AND c.line_no = vl.line_no AND c.status = 'active'
                         AND c.bank_on <= $3)
      ORDER BY v.voucher_date, v.id, vl.line_no`, { asOnParam: '$3', accountParam: '$2' }), [account.ledger_id, account.id, day, openSets]))
    .map(gaEntryOut).filter(e => !e.is_opening && !(e.cancelled_pair && !e.set_key && !e.clearance_id));
  const bankRows = await run(
    `SELECT bl.id, bl.statement_id, bl.row_no, bl.txn_date, bl.description, bl.reference, bl.debit, bl.credit, bl.balance, bl.status, bl.ignore_reason,
            bl.drafted_voucher_id
       FROM ga_bank_lines bl
      WHERE bl.bank_account_id = $1 AND bl.txn_date <= $2
        AND (bl.status IN ('unmatched', 'ignored')
             OR (bl.status = 'matched' AND EXISTS (SELECT 1 FROM ga_bank_matches m WHERE m.bank_line_id = bl.id AND m.status = 'active'
                                                     AND m.set_key = ANY($3::uuid[]))))
      ORDER BY bl.txn_date, bl.id`, [account.id, day, openSets]);
  const lines = bankRows.map(gaBankLineOut);
  const bankOnly = lines.filter(l => l.status !== 'ignored');
  const ignored = lines.filter(l => l.status === 'ignored');
  // The statement's balance as on the day: the last line dated by then that shows one, carried through the lines after it (dated by
  // then, in the statement's order) that show none, so a statement whose last lines carry no balance column still says what the bank
  // held. Lines set aside count here too: the bank moved that money, whatever the books make of it.
  const last = (await run(
    `SELECT bl.id, bl.txn_date, bl.balance, bl.statement_id FROM ga_bank_lines bl
      WHERE bl.bank_account_id = $1 AND bl.txn_date <= $2 AND bl.balance IS NOT NULL ORDER BY bl.txn_date DESC, bl.id DESC LIMIT 1`, [account.id, day]))[0];
  const carried = last ? (await run(
    `SELECT COUNT(*)::int AS n, COALESCE(SUM(bl.credit - bl.debit), 0) AS moved FROM ga_bank_lines bl
      WHERE bl.bank_account_id = $1 AND bl.txn_date <= $2 AND (bl.txn_date, bl.id) > ($3::text, $4::int)`, [account.id, day, last.txn_date, last.id]))[0] : null;
  const statement = typed != null
    ? { balance_paise: typed, source: 'typed', line_id: null, on: day }
    : last ? {
      balance_paise: gaToPaise(last.balance) + gaToPaise(carried.moved), source: 'statement', line_id: last.id, on: last.txn_date,
      statement_id: last.statement_id, carried_lines: carried.n,
    } : { balance_paise: null, source: null, line_id: null, on: null };
  return {
    account: gaAccountOut(account), as_on: day, statement,
    figures: gaBrsFigures({ book_balance_paise: book, statement_balance_paise: statement.balance_paise, uncleared, bank_only: bankOnly }),
    uncleared, bank_only: bankOnly, ignored, open_sets: openSets.length,
  };
}

const GA_RECON_COLS = `r.id, r.book_id, r.bank_account_id, r.as_on, r.statement_balance, r.book_balance, r.uncleared_debits, r.uncleared_credits,
  r.bank_only_credits, r.bank_only_debits, r.difference, r.status, r.completed_by, r.completed_at, r.notes, r.created_by, r.created_at`;
const GA_RECON_MONEY = ['statement_balance', 'book_balance', 'uncleared_debits', 'uncleared_credits', 'bank_only_credits', 'bank_only_debits', 'difference'];

// Complete a reconciliation (body: { bank_account_id, as_on, statement_balance_paise, notes, accept_difference, client_key }). Worked out
// again here, under the account's lock, from what the account holds (the screen's figures are never taken on trust); a difference other
// than nothing is completed only with accept_difference: true (the screen asks first: a difference is the business's call, never a
// hard stop), and noted. The row is the snapshot: every figure and every item, as it stood; a trigger keeps it as it is. Statements of
// the account whose every line is now matched or set aside, and that end by the day, are marked reconciled. One audit row.
export async function gaCompleteRecon(qc, oc, input, actor) {
  const by = gaBankActor(actor);
  const b = input ?? {};
  const accountId = gaIdOf(b.bank_account_id);
  if (accountId == null) throw gaBankBad('Say which account is reconciled.', 'bank_account_id');
  const key = gaClientKey(b.client_key);
  await gaBankLock(oc, accountId);
  if (key) {
    const again = await oc('SELECT id, created_by_id, bank_account_id FROM ga_bank_recons WHERE client_key = $1::uuid', [key]);
    if (again) {
      if (again.created_by_id !== by.id || again.bank_account_id !== accountId) throw gaError(409, 'GA_DUPLICATE_KEY');
      return { ...(await gaReconView(again.id, qc)), existing: true };
    }
  }
  const bookId = gaIdOf(b.book_id);
  await gaAccountIn(qc, accountId, bookId ?? null, { kinds: ['bank', 'card', 'wallet'] });
  const notes = gaOptionalText(b.notes, 'notes', GA_TEXT.notes);
  const recon = await gaReconciliation(qc, accountId, { as_on: b.as_on, statement_balance_paise: b.statement_balance_paise });
  const f = recon.figures;
  if (f.statement_balance_paise == null) {
    throw gaBankBad(`No statement line of ${recon.account.ledger_name} dated by ${recon.as_on} shows a balance: type the balance the statement shows.`, 'statement_balance_paise');
  }
  if (f.difference_paise !== 0 && b.accept_difference !== true) {
    throw gaError(409, 'GA_UNBALANCED', `The statement and the books differ by ${gaFormatINR(f.difference_paise)} as on ${recon.as_on}. Find it, or complete the reconciliation with the difference noted.`,
      { difference_paise: f.difference_paise });
  }
  const snapshot = {
    figures: f, statement: recon.statement, uncleared: recon.uncleared, bank_only: recon.bank_only, ignored: recon.ignored,
    account: { id: recon.account.id, name: recon.account.ledger_name, bank_name: recon.account.bank_name, account_last4: recon.account.account_last4 },
  };
  const made = await oc(
    `INSERT INTO ga_bank_recons (book_id, bank_account_id, as_on, statement_balance, book_balance, uncleared_debits, uncleared_credits, bank_only_credits,
                                 bank_only_debits, difference, status, completed_by_id, completed_by, completed_at, notes, snapshot, client_key,
                                 created_by_id, created_by)
     VALUES ($1, $2, $3, $4::numeric, $5::numeric, $6::numeric, $7::numeric, $8::numeric, $9::numeric, $10::numeric, 'completed', $11, $12, now(), $13,
             $14::jsonb, $15::uuid, $11, $12)
     RETURNING id`,
    [recon.account.book_id, accountId, recon.as_on, gaFromPaise(f.statement_balance_paise), gaFromPaise(f.book_balance_paise),
      gaFromPaise(f.uncleared_deposits_paise), gaFromPaise(f.uncleared_withdrawals_paise), gaFromPaise(f.bank_only_deposits_paise),
      gaFromPaise(f.bank_only_withdrawals_paise), gaFromPaise(f.difference_paise), by.id, by.name, notes, JSON.stringify(snapshot), key]);
  const marked = await qc(
    `UPDATE ga_bank_statements s SET status = 'reconciled'
      WHERE s.bank_account_id = $1 AND s.status = 'imported' AND s.period_to <= $2
        AND NOT EXISTS (SELECT 1 FROM ga_bank_lines bl WHERE bl.statement_id = s.id AND bl.status = 'unmatched') RETURNING s.id`, [accountId, recon.as_on]);
  await gaAudit(qc, {
    bookId: recon.account.book_id, entity: 'bank_recon', entityId: made.id, action: 'complete', userId: by.id, userName: by.name,
    reason: f.difference_paise !== 0 ? `Completed with a difference of ${gaFormatINR(f.difference_paise)}` : null,
    after: { account_id: accountId, as_on: recon.as_on, figures: f, uncleared: recon.uncleared.length, bank_only: recon.bank_only.length,
      statements_reconciled: marked.map(m => m.id), notes },
  });
  return { ...(await gaReconView(made.id, qc)), existing: false };
}

// An account's completed reconciliations, newest first.
export async function gaListRecons(accountId) {
  const account = await gaAccountRow(q, accountId);
  if (!account) throw gaMissing();
  const rows = await q(`SELECT ${GA_RECON_COLS} FROM ga_bank_recons r WHERE r.bank_account_id = $1 ORDER BY r.as_on DESC, r.id DESC LIMIT 500`, [account.id]);
  return { account: gaAccountOut(account), recons: rows.map(r => gaOut(r, GA_RECON_MONEY)) };
}

// One reconciliation with its snapshot, and whether it still holds: worked out again as on its day, from the account as it is now, do
// the figures come out the same? A match undone since, or an entry dated back into its period, says no.
export async function gaReconView(reconId, run = q) {
  const id = gaIdOf(reconId);
  if (id == null) throw gaMissing();
  const r = (await run(`SELECT ${GA_RECON_COLS}, r.snapshot FROM ga_bank_recons r WHERE r.id = $1`, [id]))[0];
  if (!r) throw gaMissing();
  const now = await gaReconciliation(run, r.bank_account_id, { as_on: r.as_on, statement_balance_paise: gaToPaise(r.statement_balance) });
  const then = r.snapshot?.figures ?? {};
  const keys = ['book_balance_paise', 'uncleared_deposits_paise', 'uncleared_withdrawals_paise', 'bank_only_deposits_paise', 'bank_only_withdrawals_paise', 'difference_paise'];
  const holds = keys.every(k => then[k] === now.figures[k]);
  const { snapshot, ...row } = r;
  return { recon: gaOut(row, GA_RECON_MONEY), snapshot, still_holds: holds, now: holds ? null : now.figures };
}

// ── The demo (local preview only) ────────────────────────────────────────────────────────────────────────────────

// A save key that is the same on every run for one book and one step: a second run finds what the first made.
const gaDemoKey = (bookId, step) => {
  const h = sha256(`ga-demo-banking:${bookId}:${step}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

// The demo of Cash and banking, for the local preview (design §12), made THROUGH this slice's own functions so every row is a real,
// audited workflow: the demo bank account "Demo Bank — Current A/c ••1234" and the cash float "Cash — Supervisor float (Demo)" held by a
// supervisor; the money the bank held before the statement (capital introduced on the first day of the books' first open month, sized so
// the books agree with the statement's opening balance, and, with every other earlier entry of the account, cleared by hand: Alt+R);
// a receipt from Northwind and a
// payment to Greyleaf, entered as an accountant would; the sample statement docs/ga-samples/demo-bank-statement.csv imported (its days
// moved into the book's first open month when November 2026 is not one of the books' months); its two lines that match the vouchers
// confirmed from the suggestions; a bank-charges voucher drafted from its charges line (F7), posted and so matched; a float top-up
// (a transfer, left uncleared: it is on no statement yet) and a count of the float; then one reconciliation completed as on the
// statement's last day, with nothing left to find (Bluepeak's deposit and the interest stay as "not in the books", for the walkthrough).
// The demo receipt and payment carry no allocation plan (their money stays on account), so they settle none of the bills the
// receivables and payables demo raises; that demo (gaSeedArapDemo) uses the same bank ledger, and is best run first, so its receipts
// and payments are in the account before the reconciliation is completed. `actors` is { accountant, approver } (or { acct, md }), each
// { id, name, roles }. Answers what it made. A second run makes nothing twice.
export async function gaSeedBankingDemo(qc, oc, { bookId, actors, sampleCsv = null } = {}) {
  const acct = actors?.accountant ?? actors?.acct;
  const md = actors?.approver ?? actors?.md ?? actors?.owner ?? acct;
  if (!acct) throw new Error('gaSeedBankingDemo needs actors { accountant, approver }');
  const groups = new Map((await qc('SELECT id, name FROM ga_groups WHERE book_id = $1', [bookId])).map(g => [g.name.toLowerCase(), g.id]));
  const group = name => {
    const id = groups.get(name.toLowerCase());
    if (id == null) throw new Error(`gaSeedBankingDemo: the book has no group "${name}"`);
    return id;
  };
  const ledgerOf = async (names, groupName) => {
    for (const name of names) {
      const row = await oc('SELECT id FROM ga_ledgers WHERE book_id = $1 AND lower(name) = lower($2)', [bookId, name]);
      if (row) return row.id;
    }
    return (await gaCreateLedger(qc, oc, { book_id: bookId, group_id: group(groupName), name: names[0] }, acct)).id;
  };
  const [debtors, creditors] = GA_PARTY_GROUPS;
  const L = {
    bank: await ledgerOf(['Demo Bank — Current A/c ••1234', 'Demo Bank Current A/c 1234'], GA_BANK_CASH_GROUPS[0]),
    float: await ledgerOf(['Cash — Supervisor float (Demo)'], GA_BANK_CASH_GROUPS[1]),
    capital: await ledgerOf(['Capital — Demo Proprietor (Demo)'], 'Capital Account'),
    northwind: await ledgerOf(['Northwind Remedies Pvt Ltd (Demo)'], debtors),
    greyleaf: await ledgerOf(['Greyleaf Boards Pvt Ltd (Demo)'], creditors),
    sunvale: await ledgerOf(['Sunvale Foods Pvt Ltd (Demo)'], debtors),
    charges: await ledgerOf(['Bank Charges (Demo)'], 'Indirect Expenses'),
  };
  const accountOf = async (ledgerId, fields) => {
    const have = await oc('SELECT id FROM ga_bank_accounts WHERE ledger_id = $1', [ledgerId]);
    return have ? have.id : (await gaCreateBankAccount(qc, oc, { book_id: bookId, ledger_id: ledgerId, ...fields }, acct)).id;
  };
  const bankId = await accountOf(L.bank, { kind: 'bank', bank_name: 'Demo Bank', branch: 'Demo Branch (Demo)', account_last4: '1234', ifsc: 'DEMO0001234' });
  const floatId = await accountOf(L.float, { kind: 'cash', holder: 'Shift supervisor (Demo)', float_limit_paise: 2500000, notes: 'Petty cash float (Demo)' });
  const bank = await gaAccountRow(qc, bankId);

  // The sample statement, its days moved into the first open month of the books when its own month is not open.
  const text = sampleCsv ?? GA_DEMO_STATEMENT;
  const { rows } = gaParseCsv(text);
  const header = gaFindStatementHeader(rows);
  let { lines } = gaStatementLines(rows, { mapping: header.mapping, first_row: header.index + 1 });
  const month = await oc(`SELECT start_date FROM ga_periods WHERE book_id = $1 AND status = 'open' ORDER BY start_date LIMIT 1`, [bookId]);
  if (!month) throw new Error('gaSeedBankingDemo: the book has no open month');
  const sampleMonth = lines[0].txn_date.slice(0, 7);
  const openSample = await oc(`SELECT 1 FROM ga_periods WHERE book_id = $1 AND status = 'open' AND start_date = $2`, [bookId, `${sampleMonth}-01`]);
  const ym = openSample ? sampleMonth : month.start_date.slice(0, 7);
  const moved = ym !== sampleMonth;
  lines = lines.map(l => ({ ...l, txn_date: `${ym}-${l.txn_date.slice(8)}` }));
  const day = n => `${ym}-${String(n).padStart(2, '0')}`;
  const made = { accounts: { bank: bankId, float: floatId }, vouchers: {}, moved_to: moved ? ym : null };

  const post = async voucher => {
    const v = await oc('SELECT id, status FROM ga_vouchers WHERE id = $1', [voucher.id]);
    if (v.status !== 'draft') return v;
    const sent = await gaSubmitVoucher(qc, oc, v.id, acct);
    return sent.status === 'submitted' && md && md.id !== acct.id ? gaApproveVoucher(qc, oc, v.id, md) : sent;
  };
  const draft = async (step, spec) => {
    const v = await post(await gaCreateTaxedDraft(qc, oc, { book_id: bookId, client_key: gaDemoKey(bookId, step), ...spec }, acct));
    made.vouchers[step] = v.id;
    return v;
  };
  // The money the bank held before the statement: what its first line says the account held, less what the books already have in the
  // account before that day (the receivables, payroll and rent demos pay in and out of it), brought in as capital on the first day of
  // the books' first open month. In a book where nothing else touches the account that is the statement's ₹5,00,000.
  const statementFrom = lines.map(l => l.txn_date).sort()[0];
  const firstLine = [...lines].sort((a, b) => (a.txn_date < b.txn_date ? -1 : a.txn_date > b.txn_date ? 1 : a.row_no - b.row_no))[0];
  const opening = firstLine.balance_paise == null ? 50000000 : firstLine.balance_paise - (firstLine.deposit_paise || 0) + (firstLine.withdrawal_paise || 0);
  const capitalKey = gaDemoKey(bookId, 'capital');
  let capitalPaise = opening;
  if (!(await oc('SELECT 1 FROM ga_vouchers WHERE client_key = $1::uuid', [capitalKey]))) {
    const held = await oc(
      `SELECT COALESCE(SUM(l.debit - l.credit), 0) AS amount FROM ga_voucher_lines l JOIN ga_vouchers v ON v.id = l.voucher_id
        WHERE v.book_id = $1 AND l.ledger_id = $2 AND v.status = 'posted' AND v.voucher_date < $3`, [bookId, L.bank, statementFrom]);
    capitalPaise = opening - gaToPaise(held.amount);
  }
  const capital = capitalPaise > 0 ? await draft('capital', {
    voucher_type: 'receipt', voucher_date: month.start_date, narration: 'Capital introduced into the current account (Demo)', reference: 'CAP-DEMO-1',
    lines: [{ ledger_id: L.bank, debit_paise: capitalPaise, credit_paise: 0 }, { ledger_id: L.capital, debit_paise: 0, credit_paise: capitalPaise }],
  }) : null;
  await draft('northwind', {
    voucher_type: 'receipt', voucher_date: day(15), narration: 'Part payment received, on account (Demo)', reference: 'NEFT DEMO0001',
    party_ledger_id: L.northwind,
    lines: [{ ledger_id: L.bank, debit_paise: 6000000, credit_paise: 0 }, { ledger_id: L.northwind, debit_paise: 0, credit_paise: 6000000 }],
  });
  await draft('greyleaf', {
    voucher_type: 'payment', voucher_date: day(18), narration: 'Board supplier paid, on account (Demo)', reference: 'RTGS DEMO0002',
    party_ledger_id: L.greyleaf,
    lines: [{ ledger_id: L.greyleaf, debit_paise: 15000000, credit_paise: 0 }, { ledger_id: L.bank, debit_paise: 0, credit_paise: 15000000 }],
  });

  // The statement (once), the two matches the suggestions find, the charges drafted from their line and matched once posted.
  const statementKey = gaDemoKey(bookId, 'statement');
  const already = await oc('SELECT id FROM ga_bank_statements WHERE client_key = $1::uuid', [statementKey]);
  if (!already) {
    await gaImportStatement(qc, oc, {
      book_id: bookId, bank_account_id: bankId, file_name: moved ? `demo-bank-statement.csv (days moved to ${ym})` : 'demo-bank-statement.csv',
      file_sha256: sha256(lines.map(l => JSON.stringify(l)).join('\n')), lines, client_key: statementKey,
      mapping: { header: rows[header.index], mapping: header.mapping, date_format: 'DMY', gap: 1 },
    }, acct);
  }
  // Every entry of the account dated before the statement's first day — the capital, and whatever the other demos paid in and out
  // before it — is cleared by hand on its own day, as Alt+R does: it was in the account before the first statement imported.
  const earlier = await qc(
    `SELECT l.voucher_id, l.line_no, v.voucher_date FROM ga_voucher_lines l JOIN ga_vouchers v ON v.id = l.voucher_id
      WHERE v.book_id = $1 AND l.ledger_id = $2 AND v.status = 'posted' AND v.voucher_date < $3
        AND NOT EXISTS (SELECT 1 FROM ga_bank_clearances c WHERE c.voucher_id = l.voucher_id AND c.line_no = l.line_no AND c.status = 'active')
        AND NOT EXISTS (SELECT 1 FROM ga_bank_matches m WHERE m.voucher_id = l.voucher_id AND m.line_no = l.line_no AND m.status = 'active')
      ORDER BY v.voucher_date, l.voucher_id, l.line_no`, [bookId, L.bank, statementFrom]);
  for (let i = 0; i < earlier.length; i += GA_SET_MAX) {
    await gaClearEntries(qc, oc, { book_id: bookId, bank_account_id: bankId,
      entries: earlier.slice(i, i + GA_SET_MAX).map(e => ({ voucher_id: e.voucher_id, line_no: e.line_no, bank_on: e.voucher_date })),
      reason: 'In the account before the first statement imported (Demo)' }, acct);
  }
  await gaConfirmExactMatches(qc, oc, { book_id: bookId, bank_account_id: bankId }, acct);
  const charges = await oc(`SELECT id, status, drafted_voucher_id FROM ga_bank_lines WHERE bank_account_id = $1 AND description ILIKE 'BANK CHARGES%' ORDER BY id LIMIT 1`, [bankId]);
  if (charges?.drafted_voucher_id) made.vouchers.charges = charges.drafted_voucher_id;
  if (charges && charges.status === 'unmatched') {
    const drafted = charges.drafted_voucher_id ? { vouchers: [{ id: charges.drafted_voucher_id }] }
      : await gaDraftFromLines(qc, oc, { book_id: bookId, bank_account_id: bankId, bank_line_ids: [charges.id], ledger_id: L.charges,
        narration: 'Bank charges for the month (Demo)', client_key: gaDemoKey(bookId, 'charges') }, acct);
    made.vouchers.charges = (await post(drafted.vouchers[0])).id;
    await gaConfirmExactMatches(qc, oc, { book_id: bookId, bank_account_id: bankId }, acct);
  }

  // The float: a top-up from the bank on the statement's last day (not on any statement yet), then a count of it.
  const lastDay = lines.map(l => l.txn_date).sort()[lines.length - 1];
  const topUp = await gaCreateTransfer(qc, oc, { book_id: bookId, from_account_id: bankId, to_account_id: floatId, amount_paise: 1000000,
    transfer_on: lastDay, narration: 'Float top-up for the shift supervisor (Demo)', client_key: gaDemoKey(bookId, 'topup') }, acct);
  made.vouchers.topup = (await post(topUp.voucher)).id;
  const { gaRecordCashCount } = await import('./ga-banking-cheques.js');
  if (!(await oc('SELECT 1 FROM ga_cash_counts WHERE client_key = $1::uuid', [gaDemoKey(bookId, 'count')]))) {
    await gaRecordCashCount(qc, oc, { book_id: bookId, bank_account_id: floatId, counted_on: lastDay, denominations: { 500: 18, 100: 10 },
      notes: 'Counted at the end of the shift (Demo)', client_key: gaDemoKey(bookId, 'count') }, acct);
  }

  // A cheque book for the bank, a customer's post-dated cheque for the month after (its receipt is made on its day, never before), and
  // the board supplier as the bank's portal knows them (a beneficiary code and the last four digits, never a whole account number).
  const { gaCreateChequeBook, gaRecordCheque, gaSaveBeneficiary } = await import('./ga-banking-cheques.js');
  if (!(await oc('SELECT 1 FROM ga_cheque_books WHERE bank_account_id = $1', [bankId]))) {
    await gaCreateChequeBook(qc, oc, { book_id: bookId, bank_account_id: bankId, first_no: '000101', last_no: '000150', received_on: day(1),
      notes: 'Fifty leaves, CTS-2010 (Demo)' }, acct);
  }
  const nextMonth = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 15)).toISOString().slice(0, 10);
  if (!(await oc('SELECT 1 FROM ga_cheques WHERE client_key = $1::uuid', [gaDemoKey(bookId, 'pdc')]))) {
    await gaRecordCheque(qc, oc, { book_id: bookId, bank_account_id: bankId, direction: 'received', cheque_no: '456789', dated_on: nextMonth, post_dated: true,
      amount_paise: 2500000, party_ledger_id: L.sunvale, drawn_on: 'Demo Co-operative Bank, Market Road (Demo)',
      narration: 'Post-dated cheque for the February order (Demo)', client_key: gaDemoKey(bookId, 'pdc') }, acct);
  }
  if (!(await oc('SELECT 1 FROM ga_bank_beneficiaries WHERE book_id = $1 AND ledger_id = $2', [bookId, L.greyleaf]))) {
    await gaSaveBeneficiary(qc, oc, { book_id: bookId, ledger_id: L.greyleaf, beneficiary_code: 'GREYLEAFDEMO', ifsc: 'DEMO0004321', account_last4: '4321',
      mode: 'RTGS', email: 'accounts@greyleaf.example', phone: '9800000000' }, acct);
  }

  // One reconciliation, as on the statement's last day.
  const recon = await gaCompleteRecon(qc, oc, { book_id: bookId, bank_account_id: bankId, as_on: lastDay, accept_difference: true,
    notes: 'First reconciliation of the demo account (Demo)', client_key: gaDemoKey(bookId, 'recon') }, acct);
  made.recon = { id: recon.recon.id, difference_paise: recon.recon.difference_paise };
  made.bank = { id: bank.id, ledger_id: bank.ledger_id };
  made.ledgers = L;
  return made;
}

// The sample statement of docs/ga-samples/demo-bank-statement.csv, as the file has it (the seed reads no file: it runs where the repo's
// docs may not be).
export const GA_DEMO_STATEMENT = [
  'Txn Date,Description,Ref No,Withdrawal,Deposit,Balance',
  '15/11/2026,NEFT CR NORTHWIND REMEDIES DEMO UTR DEMO0001,DEMO0001,,60000.00,560000.00',
  '18/11/2026,RTGS DR GREYLEAF BOARDS DEMO UTR DEMO0002,DEMO0002,150000.00,,410000.00',
  '19/11/2026,BANK CHARGES NOV,,590.00,,409410.00',
  '20/11/2026,NEFT CR BLUEPEAK PHARMA DEMO UTR DEMO0003,DEMO0003,,52500.00,461910.00',
  '20/11/2026,INTEREST CREDIT,,,1250.00,463160.00',
  '',
].join('\n');

// ── For the routes: the book a row lives in ──────────────────────────────────────────────────────────────────────

const GA_BANK_ROW_BOOK = Object.freeze({
  account: 'SELECT book_id FROM ga_bank_accounts WHERE id = $1',
  statement: 'SELECT book_id FROM ga_bank_statements WHERE id = $1',
  line: 'SELECT book_id FROM ga_bank_lines WHERE id = $1',
  clearance: 'SELECT book_id FROM ga_bank_clearances WHERE id = $1',
  recon: 'SELECT book_id FROM ga_bank_recons WHERE id = $1',
  cheque_book: 'SELECT book_id FROM ga_cheque_books WHERE id = $1',
  cheque: 'SELECT book_id FROM ga_cheques WHERE id = $1',
  slip: 'SELECT book_id FROM ga_deposit_slips WHERE id = $1',
  batch: 'SELECT book_id FROM ga_payment_batches WHERE id = $1',
  beneficiary: 'SELECT book_id FROM ga_bank_beneficiaries WHERE id = $1',
  voucher: 'SELECT book_id FROM ga_vouchers WHERE id = $1',
});

// The book of a row a route names by its id ({ id, bookId }), read through the pool BEFORE the route's transaction. An id that cannot be
// a row is { id: null }; a row that is not there has bookId null, which gaRequire refuses as it refuses another book's (403), so a
// refusal never says whether the row is there.
export async function gaBankRowBook(kind, value) {
  if (!Object.hasOwn(GA_BANK_ROW_BOOK, kind)) throw new Error(`gaBankRowBook: no row kind ${kind}`);
  const id = gaIdOf(value);
  if (id == null) return { id: null, bookId: null };
  const row = await one(GA_BANK_ROW_BOOK[kind], [id]);
  return { id, bookId: row?.book_id ?? null };
}

// The book of a match set, by its key.
export async function gaMatchSetBook(value) {
  const key = gaUuidOf(value);
  if (!key) return { key: null, bookId: null };
  const row = await one('SELECT book_id FROM ga_bank_matches WHERE set_key = $1::uuid LIMIT 1', [key]);
  return { key, bookId: row?.book_id ?? null };
}
