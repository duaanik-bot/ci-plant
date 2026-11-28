-- GENERAL ACCOUNTING — Assisted entry and migration (S7b, design 2026-11-20 §8.8): the document inbox and the Tally and spreadsheet migration.
--
-- This slice's own migration. Only the Assisted entry and migration slice adds to it: every statement idempotent (CREATE … IF NOT
-- EXISTS, a constraint dropped IF EXISTS and added again), every new table with row-level security on, the anon and authenticated roles
-- revoked and the guarded realtime ping, as 20261120130000_ga_extensions.sql does, and every table it adds reported for GA_EXT_TABLES
-- (design §9).
--
-- What the slice keeps where:
--   ga_documents          (Foundation) a file in the inbox: status new → extracted → reviewed, what was read from it in `extracted`
--                         (the fields with their confidence and source, and the values the person confirmed in extracted.review), the
--                         draft made from it in voucher_id, and duplicate_of_id for the same bytes kept earlier
--   ga_imports            (core, purpose widened by the Foundation) one upload of Tally XML or a spreadsheet, purpose 'masters' or
--                         'vouchers'; its mapping and counts in summary
--   ga_import_masters     (Foundation) a staged group or ledger
--   ga_import_vouchers    (Foundation) a staged voucher with its lines and bill allocations (and their Tally types)
--   ga_import_maps        (here) the mappings a book remembers from one import to the next: a Tally voucher type to a General
--                         Accounting type (or "skip"), a Tally ledger to a ledger, a Tally group to a group
--
-- NOT applied to any remote database: local preview only until Anik says so.
--
-- Mirrored locally by server/src/db.js init(), which replays it after 20261120130000_ga_extensions.sql and the slices before it — so it
-- must stay idempotent.

CREATE TABLE IF NOT EXISTS ga_import_maps (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  kind TEXT NOT NULL CHECK (kind IN ('voucher_type', 'ledger', 'group')),
  source_name TEXT NOT NULL CHECK (btrim(source_name) <> ''),           -- the name as the file spells it
  source_key TEXT NOT NULL CHECK (btrim(source_key) <> ''),             -- the name as matching reads it: lower case, spaces once
  target_type TEXT CHECK (target_type IN ('journal', 'receipt', 'payment', 'contra', 'sales', 'purchase', 'credit_note', 'debit_note', 'skip')),
  target_ledger_id INTEGER,
  target_group_id INTEGER,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (book_id, kind, source_key)
);
-- A map points at a ledger or a group of its own book; a group deleted takes its maps with it (a map never holds a group in place).
ALTER TABLE ga_import_maps DROP CONSTRAINT IF EXISTS ga_import_maps_ledger_book_fk,
  ADD CONSTRAINT ga_import_maps_ledger_book_fk FOREIGN KEY (target_ledger_id, book_id) REFERENCES ga_ledgers (id, book_id) ON DELETE CASCADE;
ALTER TABLE ga_import_maps DROP CONSTRAINT IF EXISTS ga_import_maps_group_book_fk,
  ADD CONSTRAINT ga_import_maps_group_book_fk FOREIGN KEY (target_group_id, book_id) REFERENCES ga_groups (id, book_id) ON DELETE CASCADE;
-- Exactly one target, the one its kind takes. NOT VALID because Tally's items and parties (20261127120000_ga_tally_items.sql) add two more
-- kinds to this check and validate it, and init() replays this file over their rows at each boot.
ALTER TABLE ga_import_maps DROP CONSTRAINT IF EXISTS ga_import_maps_one_target,
  ADD CONSTRAINT ga_import_maps_one_target CHECK (
    (kind = 'voucher_type' AND target_type IS NOT NULL AND target_ledger_id IS NULL AND target_group_id IS NULL)
    OR (kind = 'ledger' AND target_type IS NULL AND target_ledger_id IS NOT NULL AND target_group_id IS NULL)
    OR (kind = 'group' AND target_type IS NULL AND target_ledger_id IS NULL AND target_group_id IS NOT NULL)) NOT VALID;
CREATE INDEX IF NOT EXISTS idx_fk_ga_import_maps_book_id ON ga_import_maps (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_import_maps_target_ledger_id ON ga_import_maps (target_ledger_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_import_maps_target_group_id ON ga_import_maps (target_group_id);

-- The reads the slice makes often: an import's staged rows by status, a book's documents by status, a live voucher by its Tally GUID.
CREATE INDEX IF NOT EXISTS idx_ga_import_vouchers_import_status ON ga_import_vouchers (import_id, status);
CREATE INDEX IF NOT EXISTS idx_ga_import_vouchers_book_key ON ga_import_vouchers (book_id, source_key);
CREATE INDEX IF NOT EXISTS idx_ga_import_masters_import_status ON ga_import_masters (import_id, status);
CREATE INDEX IF NOT EXISTS idx_ga_documents_book_status ON ga_documents (book_id, status);
CREATE INDEX IF NOT EXISTS idx_ga_vouchers_book_source_key ON ga_vouchers (book_id, source_type, source_key) WHERE source_key IS NOT NULL;

-- Row-level security, as the core's tables: on, with no policies, and the Supabase API roles revoked where they exist.
alter table ga_import_maps enable row level security;
do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke all on table ga_import_maps from anon;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke all on table ga_import_maps from authenticated;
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
  foreach target_table in array array['ga_import_maps'] loop
    execute pg_catalog.format(
      'create or replace trigger ci_erp_realtime_ping after insert or update or delete on public.%I for each row execute function public.ci_erp_realtime_ping()',
      target_table);
    execute pg_catalog.format(
      'create or replace trigger ci_erp_realtime_ping_truncate after truncate on public.%I for each statement execute function public.ci_erp_realtime_ping()',
      target_table);
  end loop;
end
$$;
