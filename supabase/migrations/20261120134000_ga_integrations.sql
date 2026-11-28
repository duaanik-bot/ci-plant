-- GENERAL ACCOUNTING — Integrations and automation (S4, design 2026-11-20 §8.4): the ERP sources, posting rules, previews and runs, and the source links.
--
-- This slice's own migration. What the Foundation already made (20261120130000_ga_extensions.sql) is used as it is: the posting
-- rules (ga_posting_rules, one per book and ERP source), the source links (ga_source_links, what became of every ERP document an
-- integration has seen) and the run log (ga_integration_runs). This file adds what the automation needs beyond them:
--
--   ga_posting_rules          post_from: the first day a rule posts (documents dated before it are in the opening balances
--                             brought over from Tally, so they are left alone); confirmed_*: who confirmed a valuation basis
--                             that needs a professional's confirmation, when and why
--   ga_source_links           what the document said when it was last seen (seen_fingerprint, against `fingerprint`, which is
--                             what the books carry or what a person accepted), the document's own number, date, screen, party,
--                             summary and amount, the rule version and the run that last touched it, the reversal an exception
--                             asked for, and how an exception was settled (resolution: reversed, accepted or ignored, who, when, why)
--   ga_integration_runs       the rule version and the mode a run went by, the period it covered, its totals in paise, a message
--   ga_posting_rule_versions  NEW: every saved version of a posting rule, whole (a rule is versioned: every save is a version)
--   ga_integration_run_items  NEW: what one run did to one ERP document (drafted, submitted, posted, already in the books, failed,
--                             changed, deleted, skipped, pending)
--
-- A resolved exception leaves the statuses changed / deleted / failed (the Overview and the Gateway count exactly those as open):
-- accepted → posted (or drafted) with the accepted fingerprint; reversed → pending (posted again by the next run) or skipped (the
-- document is gone); ignored → skipped. The resolution columns keep who settled it and why.
--
-- The conventions are the core migration's: INTEGER identities, book_id on every row, money NUMERIC(18,2) and never NaN, dates
-- 'YYYY-MM-DD' TEXT with the format CHECK, *_by_id bare users.id and *_by the name as it was, created_* on every row. Row-level
-- security is on for every new table, with no policies, and every privilege is revoked from Supabase's anon and authenticated
-- roles where they exist; each new table carries the guarded realtime ping (as 20261120130000_ga_extensions.sql does). Nothing here
-- points at an ERP table: the ERP documents are read by the adapters (server/src/ga-sources/*.js) and named here by type and id.
-- The two new tables are reported for GA_EXT_TABLES (design §9).
--
-- NOT applied to any remote database: local preview only until Anik says so.
--
-- Mirrored locally by server/src/db.js init(), which replays it after 20261120130000_ga_extensions.sql and the slices
-- before it — so it must stay idempotent: CREATE … IF NOT EXISTS, ADD COLUMN IF NOT EXISTS.
--
-- LOCKS: the new columns take their tables' ACCESS EXCLUSIVE lock for a moment (the three tables are General Accounting's own and
-- read by nothing else); new tables lock only the tables they reference, for the length of the CREATE.
set local lock_timeout = '1s';

-- ─── Posting rules: the first day they post, and who confirmed a valuation basis ─────────────────

ALTER TABLE ga_posting_rules ADD COLUMN IF NOT EXISTS post_from TEXT CHECK (post_from ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$');
ALTER TABLE ga_posting_rules ADD COLUMN IF NOT EXISTS confirmed_by_id INTEGER;
ALTER TABLE ga_posting_rules ADD COLUMN IF NOT EXISTS confirmed_by TEXT;
ALTER TABLE ga_posting_rules ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ;
ALTER TABLE ga_posting_rules ADD COLUMN IF NOT EXISTS confirmation_note TEXT;

-- ─── Source links: the document as last seen, and how an exception was settled ──────────────────

ALTER TABLE ga_source_links ADD COLUMN IF NOT EXISTS seen_fingerprint TEXT;
ALTER TABLE ga_source_links ADD COLUMN IF NOT EXISTS doc_ref TEXT;
ALTER TABLE ga_source_links ADD COLUMN IF NOT EXISTS doc_date TEXT CHECK (doc_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$');
ALTER TABLE ga_source_links ADD COLUMN IF NOT EXISTS doc_url TEXT;
ALTER TABLE ga_source_links ADD COLUMN IF NOT EXISTS party TEXT;
ALTER TABLE ga_source_links ADD COLUMN IF NOT EXISTS summary TEXT;
ALTER TABLE ga_source_links ADD COLUMN IF NOT EXISTS amount NUMERIC(18,2) CHECK (amount <> 'NaN'::numeric);
ALTER TABLE ga_source_links ADD COLUMN IF NOT EXISTS rule_version INTEGER;
ALTER TABLE ga_source_links ADD COLUMN IF NOT EXISTS last_run_id INTEGER REFERENCES ga_integration_runs(id);
ALTER TABLE ga_source_links ADD COLUMN IF NOT EXISTS reversal_voucher_id INTEGER REFERENCES ga_vouchers(id);
ALTER TABLE ga_source_links ADD COLUMN IF NOT EXISTS resolution TEXT CHECK (resolution IN ('reversed', 'accepted', 'ignored'));
ALTER TABLE ga_source_links ADD COLUMN IF NOT EXISTS resolved_by_id INTEGER;
ALTER TABLE ga_source_links ADD COLUMN IF NOT EXISTS resolved_by TEXT;
ALTER TABLE ga_source_links ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
ALTER TABLE ga_source_links ADD COLUMN IF NOT EXISTS resolution_note TEXT;
ALTER TABLE ga_source_links ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_fk_ga_source_links_last_run_id ON ga_source_links (last_run_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_source_links_reversal_voucher_id ON ga_source_links (reversal_voucher_id);
CREATE INDEX IF NOT EXISTS idx_ga_source_links_book_status ON ga_source_links (book_id, status);

-- ─── Runs: the rule version and mode, the period, the totals ────────────────────────────────────

ALTER TABLE ga_integration_runs ADD COLUMN IF NOT EXISTS rule_id INTEGER REFERENCES ga_posting_rules(id);
ALTER TABLE ga_integration_runs ADD COLUMN IF NOT EXISTS rule_version INTEGER;
ALTER TABLE ga_integration_runs ADD COLUMN IF NOT EXISTS mode TEXT CHECK (mode IN ('review', 'draft', 'submit', 'post'));
ALTER TABLE ga_integration_runs ADD COLUMN IF NOT EXISTS date_from TEXT CHECK (date_from ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$');
ALTER TABLE ga_integration_runs ADD COLUMN IF NOT EXISTS date_to TEXT CHECK (date_to ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$');
ALTER TABLE ga_integration_runs ADD COLUMN IF NOT EXISTS totals JSONB NOT NULL DEFAULT '{}'::jsonb
  CONSTRAINT ga_integration_runs_totals_object CHECK (jsonb_typeof(totals) = 'object');
ALTER TABLE ga_integration_runs ADD COLUMN IF NOT EXISTS message TEXT;
CREATE INDEX IF NOT EXISTS idx_fk_ga_integration_runs_rule_id ON ga_integration_runs (rule_id);

-- ─── Every version of a posting rule ────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_posting_rule_versions (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  rule_id INTEGER NOT NULL REFERENCES ga_posting_rules(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  snapshot JSONB NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),   -- the whole rule as saved
  reason TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (rule_id, version)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_posting_rule_versions_book_id ON ga_posting_rule_versions (book_id);

-- ─── What a run did to each document ────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_integration_run_items (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  run_id INTEGER NOT NULL REFERENCES ga_integration_runs(id),
  source_type TEXT NOT NULL CHECK (btrim(source_type) <> ''),
  source_id TEXT NOT NULL CHECK (btrim(source_id) <> ''),
  outcome TEXT NOT NULL CHECK (outcome IN ('drafted', 'submitted', 'posted', 'existing', 'failed', 'changed', 'deleted', 'skipped', 'pending')),
  voucher_id INTEGER REFERENCES ga_vouchers(id),
  fingerprint TEXT,
  doc_ref TEXT,
  amount NUMERIC(18,2) CHECK (amount <> 'NaN'::numeric),
  message TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_integration_run_items_run_id ON ga_integration_run_items (run_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_integration_run_items_book_id ON ga_integration_run_items (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_integration_run_items_voucher_id ON ga_integration_run_items (voucher_id);
CREATE INDEX IF NOT EXISTS idx_ga_integration_run_items_source ON ga_integration_run_items (book_id, source_type, source_id);

-- Row-level security, as the core migration: on, with no policies, and the Supabase API roles revoked where they exist
-- (a local database has neither).
alter table ga_posting_rule_versions enable row level security;
alter table ga_integration_run_items enable row level security;
do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke all on table ga_posting_rule_versions, ga_integration_run_items from anon;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke all on table ga_posting_rule_versions, ga_integration_run_items from authenticated;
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
  foreach target_table in array array['ga_posting_rule_versions', 'ga_integration_run_items'] loop
    execute pg_catalog.format(
      'create or replace trigger ci_erp_realtime_ping after insert or update or delete on public.%I for each row execute function public.ci_erp_realtime_ping()',
      target_table);
    execute pg_catalog.format(
      'create or replace trigger ci_erp_realtime_ping_truncate after truncate on public.%I for each statement execute function public.ci_erp_realtime_ping()',
      target_table);
  end loop;
end
$$;
