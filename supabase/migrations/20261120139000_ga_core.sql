-- GENERAL ACCOUNTING — Core (S8, master design rows B4, B23, C1): numbering series, year-end close, feature switches, consolidation adjustments.
--
-- This slice's own migration. Only the Core slice adds to it: every statement idempotent (CREATE … IF NOT EXISTS, ADD COLUMN IF NOT
-- EXISTS), every new table with row-level security on, the anon and authenticated roles revoked and the guarded realtime ping, as
-- 20261120130000_ga_extensions.sql does, and every table it adds reported for GA_EXT_TABLES.
--
--   ga_books.features                       a book's feature switches (Tally's F11): the keys a person has set, over the defaults of
--                                           client/src/lib/general-accounting/core.js GA_FEATURES; {} is "everything at its default"
--   ga_number_series                        a book's number series for one voucher type in one financial year (Setup › Numbering): a
--                                           prefix, a suffix, the counter's width, its first number and whether it restarts every
--                                           1 April. No row is the default series, today's CI-SV-2627-0001. Numbers are still minted
--                                           only at posting (ga-vouchers.js gaPostLocked, ga-numbering.js gaMintFromSeries).
--   ga_consolidation_adjustments (+ _lines) manual elimination adjustments of the consolidated view across books: balanced, audited,
--                                           and NEVER posted to a book. An adjustment is never edited: it is made, and voided with a reason.
--
-- The year-end close (ga-yearend.js) needs nothing of its own here: its closing journals are ordinary drafts of the books, tagged
-- source_type 'yearend', and its locks are the months' own statuses.
--
-- NOT applied to any remote database: local preview only until Anik says so.
--
-- Mirrored locally by server/src/db.js init(), which replays it after the earlier General Accounting migrations — so it must
-- stay idempotent.
--
-- LOCKS: the new column on ga_books takes that table's ACCESS EXCLUSIVE lock for a moment; the new tables lock only the tables they
-- reference, for the length of the CREATE.
set local lock_timeout = '1s';

-- ─── Feature switches (Tally's F11) ───────────────────────────────────────────

ALTER TABLE ga_books ADD COLUMN IF NOT EXISTS features JSONB NOT NULL DEFAULT '{}'::jsonb
  CONSTRAINT ga_books_features_object CHECK (jsonb_typeof(features) = 'object');
ALTER TABLE ga_books ADD COLUMN IF NOT EXISTS features_updated_by TEXT;
ALTER TABLE ga_books ADD COLUMN IF NOT EXISTS features_updated_at TIMESTAMPTZ;

-- ─── Number series (Setup › Numbering) ────────────────────────────────────────
--
-- One row per (book, voucher type, financial year). The prefix and the suffix are literal text around the counter; the counter is at
-- least `width` digits (zero-padded) and starts at `start_no`. `restart` 'yearly' (the default) is a series of its year only, so its
-- text must differ from every other year's; 'never' runs on into the years after it until a later year sets a series of its own, and
-- its count carries on. The Opening voucher keeps the default series and has no row. Whether a series can collide with another's
-- numbers, in any book, is the app's to refuse when it is set (ga-numbering.js): every voucher number is unique across the books
-- (ga_vouchers.number UNIQUE).
CREATE TABLE IF NOT EXISTS ga_number_series (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  year_id INTEGER NOT NULL REFERENCES ga_years(id),
  voucher_type TEXT NOT NULL CHECK (voucher_type IN
    ('journal', 'receipt', 'payment', 'contra', 'sales', 'purchase', 'credit_note', 'debit_note')),
  prefix TEXT NOT NULL DEFAULT '' CHECK (length(prefix) <= 20 AND prefix !~ '[[:cntrl:]]'),
  suffix TEXT NOT NULL DEFAULT '' CHECK (length(suffix) <= 20 AND suffix !~ '[[:cntrl:]]'),
  width SMALLINT NOT NULL DEFAULT 4 CHECK (width BETWEEN 1 AND 9),
  start_no INTEGER NOT NULL DEFAULT 1 CHECK (start_no BETWEEN 1 AND 999999999),
  restart TEXT NOT NULL DEFAULT 'yearly' CHECK (restart IN ('yearly', 'never')),
  notes TEXT CHECK (length(notes) <= 500),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- A series is more than a bare counter: a number that is only digits could not be told from another year's.
  CONSTRAINT ga_number_series_names_something CHECK (prefix <> '' OR suffix <> '')
);
CREATE UNIQUE INDEX IF NOT EXISTS ga_number_series_book_year_type_key ON ga_number_series (book_id, year_id, voucher_type);
CREATE INDEX IF NOT EXISTS idx_fk_ga_number_series_year_id ON ga_number_series (year_id);

-- ─── Consolidation adjustments (manual eliminations, never posted) ────────────
--
-- The consolidated view (ga-consolidation.js) adds the books' figures side by side; an adjustment is a balanced set of lines, each on a
-- ledger of one of the books, shown in the view's Eliminations column for a view whose period holds the adjustment's. It spans books,
-- so the header names none; each line names its own (the composite key keeps a line's ledger in its book).
CREATE TABLE IF NOT EXISTS ga_consolidation_adjustments (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title TEXT NOT NULL CHECK (btrim(title) <> '' AND length(title) <= 200),
  period_from TEXT NOT NULL CHECK (period_from ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  period_to TEXT NOT NULL CHECK (period_to ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  notes TEXT CHECK (length(notes) <= 2000),
  total NUMERIC(18,2) NOT NULL CHECK (total > 0 AND total <> 'NaN'::numeric),   -- the debits, which equal the credits
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'void')),
  void_reason TEXT,
  voided_by_id INTEGER,
  voided_by TEXT,
  voided_at TIMESTAMPTZ,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_consolidation_adjustments_period CHECK (period_from <= period_to),
  CONSTRAINT ga_consolidation_adjustments_void_shape CHECK ((status = 'void') = (voided_at IS NOT NULL AND void_reason IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS ga_consolidation_adjustment_lines (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  adjustment_id INTEGER NOT NULL REFERENCES ga_consolidation_adjustments(id),
  line_no SMALLINT NOT NULL CHECK (line_no >= 1),
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  ledger_id INTEGER NOT NULL,
  debit NUMERIC(18,2) NOT NULL DEFAULT 0,
  credit NUMERIC(18,2) NOT NULL DEFAULT 0,
  narration TEXT CHECK (length(narration) <= 500),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (adjustment_id, line_no),
  CONSTRAINT ga_consolidation_lines_one_side CHECK (debit >= 0 AND credit >= 0 AND ((debit > 0) <> (credit > 0))
    AND debit <> 'NaN'::numeric AND credit <> 'NaN'::numeric),
  CONSTRAINT ga_consolidation_lines_ledger_book_fk FOREIGN KEY (ledger_id, book_id) REFERENCES ga_ledgers (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_consolidation_lines_adjustment_id ON ga_consolidation_adjustment_lines (adjustment_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_consolidation_lines_ledger ON ga_consolidation_adjustment_lines (ledger_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_consolidation_lines_book_id ON ga_consolidation_adjustment_lines (book_id);

-- An adjustment is never edited (it is voided and made again), so the trail is the rows themselves. Its lines are never changed or
-- deleted; its header changes only once, from active to void, with nothing else of it changing.
create or replace function ga_consolidation_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_table_name = 'ga_consolidation_adjustment_lines' then
    raise exception using
      message = 'A consolidation adjustment''s lines are never changed or deleted. Void the adjustment and make it again.',
      detail = 'GA_ADJUSTMENT_FINAL',
      errcode = 'P0001';
  end if;
  if tg_op = 'UPDATE' and old.status = 'active' and new.status = 'void'
     and (to_jsonb(new) - array['status', 'void_reason', 'voided_by_id', 'voided_by', 'voided_at'])
       = (to_jsonb(old) - array['status', 'void_reason', 'voided_by_id', 'voided_by', 'voided_at']) then
    return new;
  end if;
  raise exception using
    message = 'A consolidation adjustment is never changed or deleted: it is voided, with a reason, and made again.',
    detail = 'GA_ADJUSTMENT_FINAL',
    errcode = 'P0001';
end;
$$;

create or replace trigger ga_consolidation_guard before update or delete on ga_consolidation_adjustments
  for each row execute function ga_consolidation_guard();
create or replace trigger ga_consolidation_guard before update or delete on ga_consolidation_adjustment_lines
  for each row execute function ga_consolidation_guard();
create or replace trigger ga_no_truncate before truncate on ga_consolidation_adjustments
  for each statement execute function ga_no_truncate();
create or replace trigger ga_no_truncate before truncate on ga_consolidation_adjustment_lines
  for each statement execute function ga_no_truncate();

-- Row-level security, as the core migration: on, with no policies, and the Supabase API roles revoked where they exist
-- (a local database has neither).
alter table ga_number_series enable row level security;
alter table ga_consolidation_adjustments enable row level security;
alter table ga_consolidation_adjustment_lines enable row level security;
do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke all on table ga_number_series, ga_consolidation_adjustments, ga_consolidation_adjustment_lines from anon;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke all on table ga_number_series, ga_consolidation_adjustments, ga_consolidation_adjustment_lines from authenticated;
  end if;
end
$$;

-- Realtime: same guarded block as the core migration (and 20260918120000_fluence_realtime_ping.sql). ga_books has its ping already.
do $$
declare
  target_table text;
begin
  if pg_catalog.to_regprocedure('public.ci_erp_realtime_ping()') is null then
    return;
  end if;
  foreach target_table in array array[
    'ga_number_series', 'ga_consolidation_adjustments', 'ga_consolidation_adjustment_lines'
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
