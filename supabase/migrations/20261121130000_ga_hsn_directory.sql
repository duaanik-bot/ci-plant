-- GENERAL ACCOUNTING — GSTN's HSN/SAC list (design docs/superpowers/specs/2026-11-21-ga-gateway-ledgers-hsn-incometax-design.md §D, plan Task 3;
-- research docs/superpowers/specs/2026-11-21-ga-hsn-directory-notes.md): the official list of HSN and SAC codes with their descriptions, which
-- every book shares, and the log of every file of it that was read.
--
--   ga_hsn_directory        one row per code of GSTN's list (https://tutorial.gst.gov.in/downloads/HSN_SAC.xlsx, sheets HSN_MSTR and
--                           SAC_MSTR): the code (2 to 8 digits, cleaned on reading: a lost leading zero given back, a space taken out),
--                           goods (HSN) or services (SAC, chapter 99), the description as GSTN wrote it (cleaned of _x000D_, line breaks and
--                           the ~ between a chapter and a heading), and whether the newest file applied still has it. A code gone from a
--                           newer file is made inactive, never deleted, and is active again when a file brings it back. added_load_id
--                           and changed_load_id name the loads that added it and last changed it, bare: a load is never deleted, and
--                           some 22,000 rows need no index for it. No rates here: those are the book's own rules (ga_hsn_codes.gst_rule_key).
--   ga_hsn_directory_loads  every file read, downloaded from GSTN on a person's press (Check for a new list) or uploaded by that person:
--                           where it came from (its URL, Last-Modified and ETag), its SHA-256, how many goods and service codes it holds,
--                           the book whose person pressed, who checked it and when, and how it ended — pending (waiting for a person to
--                           review), applied (written into the directory in one transaction) or discarded (set aside, by whom and why).
--                           diff is what it changes against the list in use (the codes it adds and makes inactive, the descriptions it
--                           changes, the codes it brings back, the counts and up to 20 samples of each, and what reading the file noted);
--                           rows holds the file's cleaned rows while it waits, and nothing once it is applied or set aside.
--
-- One file waits at a time, across the books (ga_hsn_directory_loads_one_pending; ga-hsn-directory.js takes an advisory lock first, so a
-- second press waits for the first and then finds its file). The directory is the one General Accounting table with no book_id: it is
-- GSTN's list, the same for every book. Its loads are each in a book. GSTN's file is never in the repository (GSTN's terms let it be
-- downloaded, not redistributed, and the repository is public): this migration makes the tables empty, and a person loads the list.
--
-- The conventions are the core migration's (20261120120000_general_accounting_core.sql): INTEGER identities, who did a thing a bare
-- users.id (*_by_id) and the name as it was (*_by), created_* on every load. No hard stop of its own: a load's status moves only through
-- ga-hsn-directory.js, which audits every check, apply and set-aside. Row-level security is on for both tables, with no policies, and every
-- privilege is revoked from Supabase's anon and authenticated roles where they exist. The guarded realtime ping is on ga_hsn_directory_loads
-- ONLY: an apply writes some 22,000 rows of the directory in one transaction, and the load's own row, which the same transaction changes, is
-- what announces a new list (client/src/lib/general-accounting/tables.js GA_UNANNOUNCED_TABLES names the exception). Nothing here points at
-- an ERP table. The tables are listed in client/src/lib/general-accounting/tables.js GA_SLICE_TABLES.
--
-- NOT applied to any remote database: local preview only until Anik says so.
--
-- Mirrored locally by server/src/db.js init(), which replays it after the GST portal link's — so it must stay idempotent: CREATE … IF NOT
-- EXISTS throughout.
--
-- LOCKS: the new tables lock only ga_books (the loads' book), for the length of the CREATE.
set local lock_timeout = '1s';

-- ─── The list ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_hsn_directory (
  code TEXT PRIMARY KEY CHECK (code ~ '^[0-9]{2,8}$'),
  kind TEXT NOT NULL CHECK (kind IN ('goods', 'services')),
  description TEXT NOT NULL CHECK (btrim(description) <> ''),
  active BOOLEAN NOT NULL DEFAULT true,
  added_load_id INTEGER,                     -- the load that added it, bare
  changed_load_id INTEGER,                   -- the load that last changed its description, made it inactive or brought it back, bare
  CONSTRAINT ga_hsn_directory_kind_by_chapter CHECK ((kind = 'services') = (code LIKE '99%'))   -- chapter 99 is services (SAC)
);

-- ─── Every file read ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_hsn_directory_loads (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  source TEXT NOT NULL CHECK (source IN ('download', 'upload')),
  source_url TEXT CHECK (length(source_url) <= 500),             -- where a download came from; none for an upload
  last_modified TEXT CHECK (length(last_modified) <= 100),       -- the server's Last-Modified, as it said it; none for an upload
  etag TEXT CHECK (length(etag) <= 200),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  goods_count INTEGER CHECK (goods_count >= 0),
  services_count INTEGER CHECK (services_count >= 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'discarded')),
  diff JSONB NOT NULL CHECK (jsonb_typeof(diff) = 'object'),
  rows JSONB,                                -- the file's cleaned rows, while it waits
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_by_id INTEGER,
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  decided_reason TEXT CHECK (length(decided_reason) <= 200),     -- why it was set aside: a person's words, or "A newer file was checked."
  CONSTRAINT ga_hsn_directory_loads_rows_while_pending CHECK ((status = 'pending') = (rows IS NOT NULL)),
  CONSTRAINT ga_hsn_directory_loads_decided CHECK ((status = 'pending') = (decided_at IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS ga_hsn_directory_loads_one_pending ON ga_hsn_directory_loads (status) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_fk_ga_hsn_directory_loads_book_id ON ga_hsn_directory_loads (book_id, id);

-- Row-level security, as the core migration: on, with no policies, and the Supabase API roles revoked where they exist
-- (a local database has neither).
alter table ga_hsn_directory enable row level security;
alter table ga_hsn_directory_loads enable row level security;
do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke all on table ga_hsn_directory, ga_hsn_directory_loads from anon;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke all on table ga_hsn_directory, ga_hsn_directory_loads from authenticated;
  end if;
end
$$;

-- Realtime: same guarded block as the core migration (and 20260918120000_fluence_realtime_ping.sql), on the loads ONLY. The directory is
-- left out on purpose: an apply writes some 22,000 of its rows in one transaction, and that transaction changes the load's row too, which
-- announces it. A response read from the directory is never answered from the browser's cache: the heartbeat names only tables that announce.
do $$
declare
  target_table text;
begin
  if pg_catalog.to_regprocedure('public.ci_erp_realtime_ping()') is null then
    return;
  end if;
  foreach target_table in array array[
    'ga_hsn_directory_loads'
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
