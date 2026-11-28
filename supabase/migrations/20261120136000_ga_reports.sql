-- GENERAL ACCOUNTING — Reports, overview and exports (S6, design 2026-11-20 §8.6): the financial statements, the overview, the audit pack and the book export.
--
-- This slice's own migration. Only the Reports, overview and exports slice adds to it: every statement idempotent (CREATE … IF NOT
-- EXISTS, ADD COLUMN IF NOT EXISTS, a widened CHECK dropped IF EXISTS and added again), every new table with row-level security on, the
-- anon and authenticated roles revoked and the guarded realtime ping, as 20261120130000_ga_extensions.sql does, and every table it adds
-- reported for GA_EXT_TABLES (design §9).
--
-- Three tables:
--   ga_saved_views       a login's own named settings of a report screen (period, filters, columns, hidden lines, detailed or
--                        condensed), and its Overview tiles (report 'overview'). One login's, never shown to another.
--   ga_report_mappings   how a book's groups and ledgers fall into the lines of a statement format (Schedule III for companies, the
--                        ICAI format for non-corporate entities), the overrides someone chose, and whether a person has confirmed it.
--                        The defaults live in server/src/ga-reports-ext.js; a row holds only what was changed and who confirmed.
--   ga_closing_stock     the closing stock a person entered as at a date, the Stock-in-Hand ledger it values and the profit-and-loss
--                        ledger its change goes to, and the journal drafted to bring the books to that value (posted, as every
--                        entry is, through submit and approval). Valuation from the ERP's stock is wave 2.
--
-- The conventions are the core migration's: INTEGER identities, book_id pointing at ga_books, money NUMERIC(18,2) never NaN, dates
-- 'YYYY-MM-DD' TEXT with the format CHECK, who did a thing a bare users.id (*_by_id) and the name as it was (*_by). A ledger a row names
-- is named with the row's book (the composite FK onto ga_ledgers (id, book_id)), so a row can never point into another book.
--
-- NOT applied to any remote database: local preview only until Anik says so.
--
-- Mirrored locally by server/src/db.js init(), which replays it after 20261120130000_ga_extensions.sql and the slices
-- before it — so it must stay idempotent.
--
-- LOCKS: new tables only; each locks the tables it references (ga_books, ga_ledgers, ga_vouchers) for the length of its CREATE.
set local lock_timeout = '1s';

-- ─── Saved views and Overview tiles ───────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_saved_views (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  user_id INTEGER NOT NULL,                  -- users.id, bare: whose view it is
  user_name TEXT,
  report TEXT NOT NULL CHECK (report ~ '^[a-z][a-z0-9-]{0,39}$'),     -- a Reports tab key, or 'overview' for the tiles
  name TEXT NOT NULL CHECK (btrim(name) <> '' AND char_length(name) <= 80),
  params JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(params) = 'object'),
  is_default BOOLEAN NOT NULL DEFAULT false,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ga_saved_views_name_key ON ga_saved_views (book_id, user_id, report, lower(name));
CREATE UNIQUE INDEX IF NOT EXISTS ga_saved_views_one_default ON ga_saved_views (book_id, user_id, report) WHERE is_default;
CREATE INDEX IF NOT EXISTS idx_fk_ga_saved_views_book_id ON ga_saved_views (book_id, user_id);

-- ─── Statement mappings ───────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_report_mappings (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  template TEXT NOT NULL CHECK (template IN ('schedule3', 'icai_noncorp')),
  overrides JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(overrides) = 'object'),   -- { groups: {id: line}, ledgers: {id: line} }
  status TEXT NOT NULL DEFAULT 'unconfirmed' CHECK (status IN ('unconfirmed', 'confirmed')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  confirmed_by_id INTEGER,
  confirmed_by TEXT,
  confirmed_at TIMESTAMPTZ,
  confirm_note TEXT,
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (book_id, template),
  CONSTRAINT ga_report_mappings_confirmed_by CHECK (status <> 'confirmed' OR (confirmed_by_id IS NOT NULL AND confirmed_at IS NOT NULL))
);

-- ─── Closing stock ────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_closing_stock (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  as_on TEXT NOT NULL CHECK (as_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  amount NUMERIC(18,2) NOT NULL CHECK (amount >= 0 AND amount <> 'NaN'::numeric),     -- the value entered
  stock_ledger_id INTEGER NOT NULL,          -- a ledger under Stock-in-Hand
  change_ledger_id INTEGER NOT NULL,         -- the profit-and-loss ledger the change in stock goes to
  book_balance NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (book_balance <> 'NaN'::numeric),  -- the stock ledger in the books as at as_on, then
  adjustment NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (adjustment <> 'NaN'::numeric),      -- amount - book_balance: the journal's figure, signed
  voucher_id INTEGER REFERENCES ga_vouchers(id),   -- the journal drafted; NULL when the books already showed the value
  basis TEXT,                                -- how it was valued (cost, NRV, physical count …)
  notes TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_closing_stock_stock_ledger_book_fk FOREIGN KEY (stock_ledger_id, book_id) REFERENCES ga_ledgers (id, book_id),
  CONSTRAINT ga_closing_stock_change_ledger_book_fk FOREIGN KEY (change_ledger_id, book_id) REFERENCES ga_ledgers (id, book_id),
  CONSTRAINT ga_closing_stock_two_ledgers CHECK (stock_ledger_id <> change_ledger_id)
);
CREATE INDEX IF NOT EXISTS idx_ga_closing_stock_book_as_on ON ga_closing_stock (book_id, as_on);
CREATE INDEX IF NOT EXISTS idx_fk_ga_closing_stock_stock_ledger_id ON ga_closing_stock (stock_ledger_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_closing_stock_change_ledger_id ON ga_closing_stock (change_ledger_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_closing_stock_voucher_id ON ga_closing_stock (voucher_id);

-- Row-level security, as the core migration: on, with no policies, and the Supabase API roles revoked where they exist
-- (a local database has neither).
alter table ga_saved_views enable row level security;
alter table ga_report_mappings enable row level security;
alter table ga_closing_stock enable row level security;
do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke all on table ga_saved_views, ga_report_mappings, ga_closing_stock from anon;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke all on table ga_saved_views, ga_report_mappings, ga_closing_stock from authenticated;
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
  foreach target_table in array array['ga_saved_views', 'ga_report_mappings', 'ga_closing_stock'] loop
    execute pg_catalog.format(
      'create or replace trigger ci_erp_realtime_ping after insert or update or delete on public.%I for each row execute function public.ci_erp_realtime_ping()',
      target_table);
    execute pg_catalog.format(
      'create or replace trigger ci_erp_realtime_ping_truncate after truncate on public.%I for each statement execute function public.ci_erp_realtime_ping()',
      target_table);
  end loop;
end
$$;
