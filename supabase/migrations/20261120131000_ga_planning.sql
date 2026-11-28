-- GENERAL ACCOUNTING — Planning (S1, design 2026-11-20 §8.1; master design rows A, B1, B26–28, B31, B58, B59): dimensions and their values, the ledger master's new fields, budgets and recurring journals.
--
-- This slice's own migration. The Foundation (20261120130000_ga_extensions.sql) already made the tables Planning works in
-- (ga_dimensions, ga_dimension_values, ga_budgets, ga_budget_lines, ga_recurring, ga_recurring_runs) and the ledger master's
-- tax and credit columns. This file adds what the master design asked for on top:
--
--   ga_ledgers         the GST registration type and the MSME/Udyam details of a party (master design row B1)
--   ga_vouchers        entry_class: a memorandum or optional voucher, which never posts until it is made regular (rows
--                      B26–28, B59); auto_reverse_on: the day a journal is reversed by the run-due job (rows B26–28)
--   ga_auto_reversals  what the run-due job did about each auto-reversing journal: reversed (and by which voucher), waiting for
--                      an Approver, failed (and why), or cancelled (and by whom). One row per journal. (A posted voucher is
--                      frozen, ga_voucher_guard, so this state cannot live on the voucher.)
--   ga_budgets_name_version_key   one budget of a name and version per year
--   ga_planning_voucher_guard     a hard stop: a memorandum or optional voucher is never submitted or posted
--
-- The conventions are the core's (20261120120000_general_accounting_core.sql): idempotent DDL (CREATE … IF NOT EXISTS, ADD
-- COLUMN IF NOT EXISTS), money NUMERIC(18,2) never NaN, dates 'YYYY-MM-DD' TEXT with the format CHECK, who did a thing a bare
-- users.id (*_by_id) and the name as it was (*_by), created_* on every row, row-level security on with the Supabase API roles
-- revoked, and the guarded realtime ping on the new table. Nothing here points outside General Accounting.
--
-- Every table and column it adds is reported for GA_EXT_TABLES and the design (design §9): the new table is ga_auto_reversals.
--
-- NOT applied to any remote database: local preview only until Anik says so.
--
-- Mirrored locally by server/src/db.js init(), which replays it after 20261120130000_ga_extensions.sql and the slices
-- before it — so it must stay idempotent.
--
-- LOCKS: the new columns take their tables' ACCESS EXCLUSIVE lock for a moment (a column with a constant default is a catalogue
-- change only); the new table locks ga_books and ga_vouchers for the length of its CREATE.
set local lock_timeout = '1s';

-- ─── The ledger master (master design row B1) ─────────────────────────────────────────

-- How a party is registered under GST: what its invoices to us, and ours to it, can carry. Regular, composition, SEZ and deemed
-- export registrations hold a GSTIN; unregistered persons, consumers and overseas parties hold none (the app refuses a GSTIN on
-- those three).
ALTER TABLE ga_ledgers ADD COLUMN IF NOT EXISTS gst_registration TEXT
  CONSTRAINT ga_ledgers_gst_registration_check CHECK (gst_registration IN ('regular', 'composition', 'unregistered', 'consumer',
    'overseas', 'sez', 'deemed_export'));
-- A supplier's MSME category and its Udyam registration number (UDYAM-XX-00-0000000), which the MSME payables report reads.
ALTER TABLE ga_ledgers ADD COLUMN IF NOT EXISTS msme_category TEXT
  CONSTRAINT ga_ledgers_msme_category_check CHECK (msme_category IN ('micro', 'small', 'medium'));
ALTER TABLE ga_ledgers ADD COLUMN IF NOT EXISTS udyam_no TEXT
  CONSTRAINT ga_ledgers_udyam_no_check CHECK (udyam_no ~ '^UDYAM-[A-Z]{2}-[0-9]{2}-[0-9]{7}$');

-- ─── Memorandum, optional and auto-reversing vouchers (master design rows B26–28, B59) ─────────────

-- regular: an ordinary voucher. memo: a memorandum voucher, Tally's — a note in voucher form that never reaches the books.
-- optional: an entry kept out of the books until someone makes it regular. Neither of the last two is ever submitted or posted
-- (ga_planning_voucher_guard, below); "Convert to regular" makes it an ordinary draft, which then goes the normal way.
ALTER TABLE ga_vouchers ADD COLUMN IF NOT EXISTS entry_class TEXT NOT NULL DEFAULT 'regular'
  CONSTRAINT ga_vouchers_entry_class_check CHECK (entry_class IN ('regular', 'memo', 'optional'));
-- The day the run-due job reverses this journal, through the normal reversal (gaReverseVoucher) dated that day. Set on the draft
-- and frozen with it once it posts (ga_voucher_guard).
ALTER TABLE ga_vouchers ADD COLUMN IF NOT EXISTS auto_reverse_on TEXT
  CONSTRAINT ga_vouchers_auto_reverse_on_check CHECK (auto_reverse_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$');
CREATE INDEX IF NOT EXISTS idx_ga_vouchers_auto_reverse_on ON ga_vouchers (book_id, auto_reverse_on) WHERE auto_reverse_on IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ga_vouchers_entry_class ON ga_vouchers (book_id, entry_class) WHERE entry_class <> 'regular';

-- What became of each auto-reversing journal once the run-due job looked at it. No row: not reached yet.
--   done       reversed: reversal_id is the posted reversal
--   waiting    the reversal was made and waits for an Approver (reversal_id); the next run looks again
--   failed     the reversal could not be made (a locked month, no year for the day…): message says why; the next run tries again
--   cancelled  someone stopped it (message: the reason); the job never touches it again
CREATE TABLE IF NOT EXISTS ga_auto_reversals (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  voucher_id INTEGER NOT NULL,
  due_on TEXT NOT NULL CHECK (due_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  status TEXT NOT NULL CHECK (status IN ('done', 'waiting', 'failed', 'cancelled')),
  reversal_id INTEGER REFERENCES ga_vouchers(id),
  message TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_run_at TIMESTAMPTZ,
  last_run_by_id INTEGER,
  last_run_by TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (voucher_id),
  CONSTRAINT ga_auto_reversals_voucher_book_fk FOREIGN KEY (voucher_id, book_id) REFERENCES ga_vouchers (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_auto_reversals_book_id ON ga_auto_reversals (book_id, status);
CREATE INDEX IF NOT EXISTS idx_fk_ga_auto_reversals_reversal_id ON ga_auto_reversals (reversal_id);

-- ─── Budgets and recurring journals ────────────────────────────────────────────

-- One budget of a name and version per financial year (the app says so first, in its own words).
CREATE UNIQUE INDEX IF NOT EXISTS ga_budgets_name_version_key ON ga_budgets (book_id, year_id, lower(name), version);
-- The run-due job's look-up: the book's switched-on templates by the day they are next due.
CREATE INDEX IF NOT EXISTS idx_ga_recurring_due ON ga_recurring (book_id, next_run_on) WHERE active;
CREATE INDEX IF NOT EXISTS idx_fk_ga_recurring_runs_recurring_id ON ga_recurring_runs (recurring_id, run_on);

-- ─── The hard stop ─────────────────────────────────────────────────────────────

-- A memorandum or optional voucher never goes into the books as it is: it is never submitted and never posted, whoever writes
-- the row. The app converts it to a regular voucher first (POST /general-accounting/vouchers/:id/convert). The refusal is
-- SQLSTATE P0001 with a GA_ code in DETAIL, as the core's hard stops are, so gaMapDbError makes it a 409 carrying this sentence.
-- It runs with an empty search_path and names no table.
create or replace function ga_planning_voucher_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.entry_class <> 'regular' and new.status in ('submitted', 'posted') then
    raise exception using
      message = case new.entry_class
        when 'memo' then 'This is a memorandum voucher, and a memorandum voucher never goes into the books. Convert it to a regular voucher first, then submit it.'
        else 'This is an optional voucher, kept out of the books until it is made regular. Convert it to a regular voucher first, then submit it.'
      end,
      detail = 'GA_MEMO_VOUCHER',
      errcode = 'P0001';
  end if;
  return new;
end;
$$;
create or replace trigger ga_planning_voucher_guard before insert or update on ga_vouchers
  for each row execute function ga_planning_voucher_guard();

-- Row-level security, as the core migration: on, with no policies, and the Supabase API roles revoked where they exist
-- (a local database has neither).
alter table ga_auto_reversals enable row level security;
do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke all on table ga_auto_reversals from anon;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke all on table ga_auto_reversals from authenticated;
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
    'ga_auto_reversals'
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
