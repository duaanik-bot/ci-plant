-- GENERAL ACCOUNTING — Cash and banking (S5, design 2026-11-20 §8.5; master design §4 rows A, B2, B13, B14, B43, B44, B59, B60, C5).
--
-- The Foundation (20261120130000_ga_extensions.sql) made the five banking tables: ga_bank_accounts, ga_bank_statements,
-- ga_bank_lines, ga_bank_matches and ga_bank_recons. This slice's migration gives them the columns the workflows need and adds
-- eight tables of its own:
--
--   ga_bank_clearances       a book entry cleared by hand with a bank date (Tally's manual reconciliation, Alt+R): a cheque that
--                            cleared before the first statement was imported, say
--   ga_cheque_books          the leaves a bank gave for an account: a range of cheque numbers
--   ga_deposit_slips         a paying-in slip: the received cheques (and cash) taken to the bank together, printed
--   ga_cheques               the cheque register: cheques issued from our books and cheques received from parties, post-dated
--                            ones included (a post-dated cheque holds the voucher it becomes, and the voucher is made only on its date)
--   ga_bank_beneficiaries    a payee as the bank's portal knows them: the beneficiary code, IFSC and the last four digits only
--   ga_payment_batches       a bulk-payment file made for the bank's upload, the file kept as it was made
--   ga_payment_batch_items   the payments in it: a payment is in one live batch at a time
--   ga_cash_counts           a quick count of a cash float (a holder's or the main cash), by denomination, against the books
--
-- Conventions are the core's and the Foundation's: INTEGER identity ids; book_id points at ga_books; money NUMERIC(18,2) and never
-- NaN; dates 'YYYY-MM-DD' TEXT with the format CHECK, named *_on (the schema test counts the *_date columns of the Foundation, and
-- a slice adds none); who did a thing is a bare users.id (*_by_id) and the name as it was (*_by); created_* on every row. A row that
-- must stay in its own book points at its parent through the parent's (id, book_id). Every foreign key is led by a full index.
-- Nothing points at an ERP table. GA never keeps a whole bank account number: the last four digits only.
--
-- One hard stop: ga_bank_recon_guard — a completed reconciliation is a snapshot, never changed or deleted (complete a new one).
--
-- Row-level security on every new table with no policies, the anon and authenticated roles revoked where they exist, and the
-- guarded realtime ping, as the core migration does. The tables it adds are reported for GA_EXT_TABLES (design §9).
--
-- NOT applied to any remote database: local preview only until Anik says so.
--
-- Mirrored locally by server/src/db.js init(), which replays it after 20261120130000_ga_extensions.sql and the slices before it — so
-- it must stay idempotent: CREATE … IF NOT EXISTS, ADD COLUMN IF NOT EXISTS, a constraint added only when it is not there yet.
set local lock_timeout = '1s';

-- ─── The Foundation's banking tables: what the workflows add to them ───────────────────────────────────────────

-- A bank or cash account: who holds a cash float and its limit, the saved statement column mapping, the bank's bulk-payment
-- layout and the cheque print layout (each a JSON object; the app has a default for each), notes, and who changed it last.
ALTER TABLE ga_bank_accounts ADD COLUMN IF NOT EXISTS holder_user_id INTEGER;
ALTER TABLE ga_bank_accounts ADD COLUMN IF NOT EXISTS float_limit NUMERIC(18,2)
  CONSTRAINT ga_bank_accounts_float_limit_check CHECK (float_limit >= 0 AND float_limit <> 'NaN'::numeric);
ALTER TABLE ga_bank_accounts ADD COLUMN IF NOT EXISTS statement_mapping JSONB
  CONSTRAINT ga_bank_accounts_statement_mapping_object CHECK (jsonb_typeof(statement_mapping) = 'object');
ALTER TABLE ga_bank_accounts ADD COLUMN IF NOT EXISTS payment_layout JSONB
  CONSTRAINT ga_bank_accounts_payment_layout_object CHECK (jsonb_typeof(payment_layout) = 'object');
ALTER TABLE ga_bank_accounts ADD COLUMN IF NOT EXISTS cheque_layout JSONB
  CONSTRAINT ga_bank_accounts_cheque_layout_object CHECK (jsonb_typeof(cheque_layout) = 'object');
ALTER TABLE ga_bank_accounts ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE ga_bank_accounts ADD COLUMN IF NOT EXISTS updated_by_id INTEGER;
ALTER TABLE ga_bank_accounts ADD COLUMN IF NOT EXISTS updated_by TEXT;
ALTER TABLE ga_bank_accounts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
-- (id, book_id), for the rows below that point at an account and must stay in its book. Added only when it is not there: a
-- unique constraint that foreign keys lean on cannot be dropped and added again on a replay.
do $$
begin
  if not exists (select 1 from pg_catalog.pg_constraint where conname = 'ga_bank_accounts_id_book_key') then
    alter table ga_bank_accounts add constraint ga_bank_accounts_id_book_key unique (id, book_id);
  end if;
end
$$;

-- A statement: the column mapping it was read with, how many of its lines were already in the books' statements (refused as
-- duplicates), who discarded it, and the save key of the upload (a double-click imports once).
ALTER TABLE ga_bank_statements ADD COLUMN IF NOT EXISTS mapping JSONB
  CONSTRAINT ga_bank_statements_mapping_object CHECK (jsonb_typeof(mapping) = 'object');
ALTER TABLE ga_bank_statements ADD COLUMN IF NOT EXISTS duplicate_count INTEGER NOT NULL DEFAULT 0
  CONSTRAINT ga_bank_statements_duplicate_count_check CHECK (duplicate_count >= 0);
ALTER TABLE ga_bank_statements ADD COLUMN IF NOT EXISTS discarded_by_id INTEGER;
ALTER TABLE ga_bank_statements ADD COLUMN IF NOT EXISTS discarded_by TEXT;
ALTER TABLE ga_bank_statements ADD COLUMN IF NOT EXISTS discarded_at TIMESTAMPTZ;
ALTER TABLE ga_bank_statements ADD COLUMN IF NOT EXISTS client_key UUID;
CREATE UNIQUE INDEX IF NOT EXISTS ga_bank_statements_client_key ON ga_bank_statements (client_key) WHERE client_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ga_bank_statements_sha ON ga_bank_statements (book_id, file_sha256);

-- A statement line: its row in the file, why it was set aside (ignored) and by whom, and the voucher made from it (F7 / Alt+F7),
-- which the line keeps so it is drafted once.
ALTER TABLE ga_bank_lines ADD COLUMN IF NOT EXISTS row_no INTEGER
  CONSTRAINT ga_bank_lines_row_no_check CHECK (row_no >= 1);
ALTER TABLE ga_bank_lines ADD COLUMN IF NOT EXISTS ignore_reason TEXT;
ALTER TABLE ga_bank_lines ADD COLUMN IF NOT EXISTS ignored_by_id INTEGER;
ALTER TABLE ga_bank_lines ADD COLUMN IF NOT EXISTS ignored_by TEXT;
ALTER TABLE ga_bank_lines ADD COLUMN IF NOT EXISTS ignored_at TIMESTAMPTZ;
ALTER TABLE ga_bank_lines ADD COLUMN IF NOT EXISTS drafted_voucher_id INTEGER REFERENCES ga_vouchers(id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_bank_lines_drafted_voucher_id ON ga_bank_lines (drafted_voucher_id);
CREATE INDEX IF NOT EXISTS idx_ga_bank_lines_account_day ON ga_bank_lines (bank_account_id, txn_date, id);

-- A match: the set it belongs to (bank lines and book entries confirmed together: one line to several entries, or several lines
-- to one entry), and why it was undone.
ALTER TABLE ga_bank_matches ADD COLUMN IF NOT EXISTS set_key UUID;
ALTER TABLE ga_bank_matches ADD COLUMN IF NOT EXISTS undo_reason TEXT;
CREATE INDEX IF NOT EXISTS idx_ga_bank_matches_set_key ON ga_bank_matches (set_key);
CREATE INDEX IF NOT EXISTS idx_ga_bank_matches_entry ON ga_bank_matches (voucher_id, line_no) WHERE status = 'active';

-- A reconciliation: the statement side of the picture beside the books' (credits and debits on the statement not yet in the books),
-- the save key of the completion, and the statement whose balance it used.
ALTER TABLE ga_bank_recons ADD COLUMN IF NOT EXISTS bank_only_credits NUMERIC(18,2) NOT NULL DEFAULT 0
  CONSTRAINT ga_bank_recons_bank_only_credits_check CHECK (bank_only_credits <> 'NaN'::numeric);
ALTER TABLE ga_bank_recons ADD COLUMN IF NOT EXISTS bank_only_debits NUMERIC(18,2) NOT NULL DEFAULT 0
  CONSTRAINT ga_bank_recons_bank_only_debits_check CHECK (bank_only_debits <> 'NaN'::numeric);
ALTER TABLE ga_bank_recons ADD COLUMN IF NOT EXISTS client_key UUID;
CREATE UNIQUE INDEX IF NOT EXISTS ga_bank_recons_client_key ON ga_bank_recons (client_key) WHERE client_key IS NOT NULL;

-- ─── The new tables ─────────────────────────────────────────────────────────────────────────────────────────────

-- A book entry (a posted voucher's line on an account's ledger) cleared by hand, with the day the bank passed it.
CREATE TABLE IF NOT EXISTS ga_bank_clearances (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  bank_account_id INTEGER NOT NULL,
  voucher_id INTEGER NOT NULL,
  line_no SMALLINT NOT NULL CHECK (line_no >= 1),
  bank_on TEXT NOT NULL CHECK (bank_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  method TEXT NOT NULL DEFAULT 'manual' CHECK (method IN ('manual')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'undone')),
  reason TEXT,
  made_by_id INTEGER,
  made_by TEXT,
  made_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  undone_by_id INTEGER,
  undone_by TEXT,
  undone_at TIMESTAMPTZ,
  undo_reason TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_bank_clearances_account_book_fk FOREIGN KEY (bank_account_id, book_id) REFERENCES ga_bank_accounts (id, book_id),
  CONSTRAINT ga_bank_clearances_voucher_book_fk FOREIGN KEY (voucher_id, book_id) REFERENCES ga_vouchers (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_bank_clearances_book_id ON ga_bank_clearances (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_bank_clearances_bank_account_id ON ga_bank_clearances (bank_account_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_bank_clearances_voucher_id ON ga_bank_clearances (voucher_id, line_no);
CREATE UNIQUE INDEX IF NOT EXISTS ga_bank_clearances_live_key ON ga_bank_clearances (voucher_id, line_no) WHERE status = 'active';

-- A cheque book: the range of leaves, the number of digits a leaf is printed with (six on a CTS-2010 leaf), when it came.
CREATE TABLE IF NOT EXISTS ga_cheque_books (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  bank_account_id INTEGER NOT NULL,
  first_no INTEGER NOT NULL CHECK (first_no >= 0),
  last_no INTEGER NOT NULL,
  digits SMALLINT NOT NULL DEFAULT 6 CHECK (digits BETWEEN 4 AND 9),
  received_on TEXT CHECK (received_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  notes TEXT,
  closed_by_id INTEGER,
  closed_by TEXT,
  closed_at TIMESTAMPTZ,
  close_reason TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_cheque_books_range_check CHECK (last_no >= first_no AND last_no - first_no < 1000),
  CONSTRAINT ga_cheque_books_id_book_key UNIQUE (id, book_id),
  CONSTRAINT ga_cheque_books_account_book_fk FOREIGN KEY (bank_account_id, book_id) REFERENCES ga_bank_accounts (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_cheque_books_book_id ON ga_cheque_books (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_cheque_books_bank_account_id ON ga_cheque_books (bank_account_id, book_id);

-- A deposit (paying-in) slip: received cheques, and any cash, taken to the bank on a day. The cash part may be drafted as a contra
-- from the cash ledger it came out of.
CREATE TABLE IF NOT EXISTS ga_deposit_slips (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  bank_account_id INTEGER NOT NULL,
  slip_on TEXT NOT NULL CHECK (slip_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  slip_ref TEXT,                                  -- the bank's counterfoil number, when the slip has one
  cash_amount NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (cash_amount >= 0 AND cash_amount <> 'NaN'::numeric),
  cash_notes JSONB CONSTRAINT ga_deposit_slips_cash_notes_object CHECK (jsonb_typeof(cash_notes) = 'object'),
  cash_ledger_id INTEGER,
  contra_voucher_id INTEGER,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'deposited', 'cancelled')),
  notes TEXT,
  deposited_by_id INTEGER,
  deposited_by TEXT,
  deposited_at TIMESTAMPTZ,
  cancelled_by_id INTEGER,
  cancelled_by TEXT,
  cancelled_at TIMESTAMPTZ,
  cancel_reason TEXT,
  client_key UUID,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_deposit_slips_id_book_key UNIQUE (id, book_id),
  CONSTRAINT ga_deposit_slips_account_book_fk FOREIGN KEY (bank_account_id, book_id) REFERENCES ga_bank_accounts (id, book_id),
  CONSTRAINT ga_deposit_slips_cash_ledger_book_fk FOREIGN KEY (cash_ledger_id, book_id) REFERENCES ga_ledgers (id, book_id),
  CONSTRAINT ga_deposit_slips_contra_book_fk FOREIGN KEY (contra_voucher_id, book_id) REFERENCES ga_vouchers (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_deposit_slips_book_id ON ga_deposit_slips (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_deposit_slips_bank_account_id ON ga_deposit_slips (bank_account_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_deposit_slips_cash_ledger_id ON ga_deposit_slips (cash_ledger_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_deposit_slips_contra_voucher_id ON ga_deposit_slips (contra_voucher_id);
CREATE UNIQUE INDEX IF NOT EXISTS ga_deposit_slips_client_key ON ga_deposit_slips (client_key) WHERE client_key IS NOT NULL;

-- The cheque register. `direction` issued: drawn by us on bank_account_id, from one of its cheque books; received: a party's cheque,
-- to be (or that was) deposited into bank_account_id. A post-dated cheque (dated after the day it was recorded) is `pending` and
-- holds `voucher_spec`, the receipt or payment it becomes: that voucher is made only on or after its date, never before.
-- Whether a cheque has CLEARED is not kept here: it is its voucher's bank entry being matched (or cleared by hand), read live.
CREATE TABLE IF NOT EXISTS ga_cheques (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  bank_account_id INTEGER NOT NULL,
  cheque_book_id INTEGER,
  direction TEXT NOT NULL CHECK (direction IN ('issued', 'received')),
  cheque_no TEXT NOT NULL CHECK (cheque_no ~ '^[0-9]{4,10}$'),
  dated_on TEXT NOT NULL CHECK (dated_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  amount NUMERIC(18,2) NOT NULL CHECK (amount >= 0 AND amount <> 'NaN'::numeric),   -- nothing only for a spoilt leaf (below)
  party_name TEXT,
  party_ledger_id INTEGER,
  drawn_on TEXT,                                  -- a received cheque: the drawer's bank and branch
  voucher_id INTEGER,
  voucher_spec JSONB CONSTRAINT ga_cheques_voucher_spec_object CHECK (jsonb_typeof(voucher_spec) = 'object'),
  status TEXT NOT NULL CHECK (status IN ('pending', 'issued', 'received', 'deposited', 'cancelled', 'bounced', 'stale')),
  post_dated BOOLEAN NOT NULL DEFAULT false,
  deposit_slip_id INTEGER,
  status_on TEXT CHECK (status_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  status_reason TEXT,
  printed_count INTEGER NOT NULL DEFAULT 0 CHECK (printed_count >= 0),
  last_printed_at TIMESTAMPTZ,
  last_printed_by TEXT,
  client_key UUID,
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_cheques_account_book_fk FOREIGN KEY (bank_account_id, book_id) REFERENCES ga_bank_accounts (id, book_id),
  CONSTRAINT ga_cheques_cheque_book_fk FOREIGN KEY (cheque_book_id, book_id) REFERENCES ga_cheque_books (id, book_id),
  CONSTRAINT ga_cheques_party_book_fk FOREIGN KEY (party_ledger_id, book_id) REFERENCES ga_ledgers (id, book_id),
  CONSTRAINT ga_cheques_voucher_book_fk FOREIGN KEY (voucher_id, book_id) REFERENCES ga_vouchers (id, book_id),
  CONSTRAINT ga_cheques_slip_book_fk FOREIGN KEY (deposit_slip_id, book_id) REFERENCES ga_deposit_slips (id, book_id),
  -- a received cheque is no leaf of ours, and only a received one goes on a paying-in slip
  CONSTRAINT ga_cheques_direction_fields CHECK ((direction = 'issued' AND deposit_slip_id IS NULL)
    OR (direction = 'received' AND cheque_book_id IS NULL)),
  -- a cheque carries its amount; only a leaf spoilt before it was written (cancelled, no voucher) carries none
  CONSTRAINT ga_cheques_amount_given CHECK (amount > 0 OR (status = 'cancelled' AND voucher_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_cheques_book_id ON ga_cheques (book_id, dated_on);
CREATE INDEX IF NOT EXISTS idx_fk_ga_cheques_bank_account_id ON ga_cheques (bank_account_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_cheques_cheque_book_id ON ga_cheques (cheque_book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_cheques_party_ledger_id ON ga_cheques (party_ledger_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_cheques_voucher_id ON ga_cheques (voucher_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_cheques_deposit_slip_id ON ga_cheques (deposit_slip_id);
-- A leaf of our own is used once, whatever became of it (a cancelled leaf is spoilt, not free again).
CREATE UNIQUE INDEX IF NOT EXISTS ga_cheques_issued_no_key ON ga_cheques (bank_account_id, cheque_no) WHERE direction = 'issued';
-- One live cheque per voucher: a second press of Issue finds the first.
CREATE UNIQUE INDEX IF NOT EXISTS ga_cheques_live_voucher_key ON ga_cheques (voucher_id)
  WHERE voucher_id IS NOT NULL AND status IN ('pending', 'issued', 'received', 'deposited');
CREATE UNIQUE INDEX IF NOT EXISTS ga_cheques_client_key ON ga_cheques (client_key) WHERE client_key IS NOT NULL;

-- A payee as the bank's own portal knows them, for the bulk-payment file and the payment advice. Never a whole account number:
-- the beneficiary code the bank registered, the IFSC, and the last four digits to check against.
CREATE TABLE IF NOT EXISTS ga_bank_beneficiaries (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  ledger_id INTEGER NOT NULL,
  name TEXT NOT NULL CHECK (btrim(name) <> ''),
  beneficiary_code TEXT,
  ifsc TEXT CHECK (ifsc ~ '^[A-Z]{4}0[A-Z0-9]{6}$'),
  account_last4 TEXT CHECK (account_last4 ~ '^[0-9]{4}$'),
  mode TEXT NOT NULL DEFAULT 'NEFT' CHECK (mode IN ('NEFT', 'RTGS', 'IMPS', 'IFT')),
  email TEXT,
  phone TEXT,
  active BOOLEAN NOT NULL DEFAULT true,
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_bank_beneficiaries_book_ledger_key UNIQUE (book_id, ledger_id),
  CONSTRAINT ga_bank_beneficiaries_ledger_book_fk FOREIGN KEY (ledger_id, book_id) REFERENCES ga_ledgers (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_bank_beneficiaries_ledger_id ON ga_bank_beneficiaries (ledger_id, book_id);

-- A bulk-payment file for the bank's upload: the layout it was made in and the file itself, kept as it was made, with its hash.
CREATE TABLE IF NOT EXISTS ga_payment_batches (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  bank_account_id INTEGER NOT NULL,
  value_on TEXT NOT NULL CHECK (value_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  layout_name TEXT NOT NULL,
  layout JSONB NOT NULL CONSTRAINT ga_payment_batches_layout_object CHECK (jsonb_typeof(layout) = 'object'),
  file_name TEXT NOT NULL,
  file_text TEXT NOT NULL,
  file_sha256 TEXT NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  line_count INTEGER NOT NULL CHECK (line_count >= 1),
  total NUMERIC(18,2) NOT NULL CHECK (total > 0 AND total <> 'NaN'::numeric),
  status TEXT NOT NULL DEFAULT 'exported' CHECK (status IN ('exported', 'cancelled')),
  notes TEXT,
  cancelled_by_id INTEGER,
  cancelled_by TEXT,
  cancelled_at TIMESTAMPTZ,
  cancel_reason TEXT,
  client_key UUID,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_payment_batches_id_book_key UNIQUE (id, book_id),
  CONSTRAINT ga_payment_batches_account_book_fk FOREIGN KEY (bank_account_id, book_id) REFERENCES ga_bank_accounts (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_payment_batches_book_id ON ga_payment_batches (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_payment_batches_bank_account_id ON ga_payment_batches (bank_account_id, book_id);
CREATE UNIQUE INDEX IF NOT EXISTS ga_payment_batches_client_key ON ga_payment_batches (client_key) WHERE client_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS ga_payment_batch_items (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  batch_id INTEGER NOT NULL,
  voucher_id INTEGER NOT NULL,
  amount NUMERIC(18,2) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'::numeric),
  beneficiary_id INTEGER REFERENCES ga_bank_beneficiaries(id),
  payee TEXT NOT NULL,
  mode TEXT,
  status TEXT NOT NULL DEFAULT 'included' CHECK (status IN ('included', 'released')),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_payment_batch_items_batch_book_fk FOREIGN KEY (batch_id, book_id) REFERENCES ga_payment_batches (id, book_id),
  CONSTRAINT ga_payment_batch_items_voucher_book_fk FOREIGN KEY (voucher_id, book_id) REFERENCES ga_vouchers (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_payment_batch_items_book_id ON ga_payment_batch_items (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_payment_batch_items_batch_id ON ga_payment_batch_items (batch_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_payment_batch_items_voucher_id ON ga_payment_batch_items (voucher_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_payment_batch_items_beneficiary_id ON ga_payment_batch_items (beneficiary_id);
-- A payment goes to the bank in one live file at a time: a second file would pay it twice.
CREATE UNIQUE INDEX IF NOT EXISTS ga_payment_batch_items_live_key ON ga_payment_batch_items (voucher_id) WHERE status = 'included';

-- A quick count of a cash float: the notes and coins counted, the books' balance that day, and the difference.
CREATE TABLE IF NOT EXISTS ga_cash_counts (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  bank_account_id INTEGER NOT NULL,
  counted_on TEXT NOT NULL CHECK (counted_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  denominations JSONB NOT NULL CONSTRAINT ga_cash_counts_denominations_object CHECK (jsonb_typeof(denominations) = 'object'),
  counted NUMERIC(18,2) NOT NULL CHECK (counted >= 0 AND counted <> 'NaN'::numeric),
  book_balance NUMERIC(18,2) NOT NULL CHECK (book_balance <> 'NaN'::numeric),
  difference NUMERIC(18,2) NOT NULL CHECK (difference <> 'NaN'::numeric),
  notes TEXT,
  client_key UUID,
  counted_by_id INTEGER,
  counted_by TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_cash_counts_account_book_fk FOREIGN KEY (bank_account_id, book_id) REFERENCES ga_bank_accounts (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_cash_counts_book_id ON ga_cash_counts (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_cash_counts_bank_account_id ON ga_cash_counts (bank_account_id, book_id, counted_on);
CREATE UNIQUE INDEX IF NOT EXISTS ga_cash_counts_client_key ON ga_cash_counts (client_key) WHERE client_key IS NOT NULL;

-- ─── The hard stop ──────────────────────────────────────────────────────────────────────────────────────────────

-- A completed reconciliation is what the account looked like as on its day, and what was signed off: never changed, never deleted.
-- A later change to the matches is shown against it (it "no longer holds"), and a new one is completed. The code has no sentence of
-- its own in ga-errors.js, so the refusal reads as this message.
create or replace function ga_bank_recon_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.status = 'completed' then
    raise exception using
      message = 'A completed reconciliation is never changed or deleted. Complete a new one as on the day.',
      detail = 'GA_RECON_COMPLETED',
      errcode = 'P0001';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;
create or replace trigger ga_bank_recon_guard before update or delete on ga_bank_recons
  for each row execute function ga_bank_recon_guard();

-- ─── Row-level security, revokes and the realtime ping (as the core migration) ────────────────────────────────────
alter table ga_bank_clearances enable row level security;
alter table ga_cheque_books enable row level security;
alter table ga_deposit_slips enable row level security;
alter table ga_cheques enable row level security;
alter table ga_bank_beneficiaries enable row level security;
alter table ga_payment_batches enable row level security;
alter table ga_payment_batch_items enable row level security;
alter table ga_cash_counts enable row level security;
do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke all on table ga_bank_clearances, ga_cheque_books, ga_deposit_slips, ga_cheques, ga_bank_beneficiaries, ga_payment_batches,
      ga_payment_batch_items, ga_cash_counts from anon;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke all on table ga_bank_clearances, ga_cheque_books, ga_deposit_slips, ga_cheques, ga_bank_beneficiaries, ga_payment_batches,
      ga_payment_batch_items, ga_cash_counts from authenticated;
  end if;
end
$$;

-- Realtime: same guarded block as the core migration (and 20260918120000_fluence_realtime_ping.sql).
do $$
declare
  target_table text;
begin
  if pg_catalog.to_regprocedure('public.ci_erp_realtime_ping()') is null then
    return;
  end if;
  foreach target_table in array array[
    'ga_bank_clearances', 'ga_cheque_books', 'ga_deposit_slips', 'ga_cheques', 'ga_bank_beneficiaries', 'ga_payment_batches',
    'ga_payment_batch_items', 'ga_cash_counts'
  ] loop
    execute pg_catalog.format(
      'create or replace trigger ci_erp_realtime_ping after insert or update or delete on public.%I for each row execute function public.ci_erp_realtime_ping()',
      target_table);
    execute pg_catalog.format(
      'create or replace trigger ci_erp_realtime_ping_truncate after truncate on public.%I for each statement execute function public.ci_erp_realtime_ping()',
      target_table);
  end loop;
end
$$;
