-- GENERAL ACCOUNTING — Fixed assets (S10, master design rows B39–B41): asset register, depreciation runs, disposals.
--
--   ga_asset_categories   a kind of asset and the book's policy for it: SLM over a useful life or WDV at a rate, the salvage,
--                         the ledgers its entries go to, and the income-tax block it belongs to
--   ga_assets             the register: one row per asset, where it came from (the posted voucher line), when it was bought and
--                         put to use, its cost, salvage and depreciation terms, and what was charged before the register
--   ga_asset_transfers    moves between locations and departments, dated, so a run charges each department for its own days
--   ga_dep_runs           a book depreciation run for a period and the draft journal it made (ga_vouchers, source 'assets')
--   ga_dep_run_lines      what that run charged, per asset and department: the register's booked depreciation
--   ga_asset_disposals    a sale or discard and the draft journal for its profit or loss
--   ga_asset_it_openings  the income-tax written-down value of a block as at the start of a tax year (from the last return)
--
-- Nothing here posts. A run and a disposal each make a DRAFT journal through gaCreateTaxedDraft, which goes into the books by the
-- normal submit / approve / post path, so the balance check, the month locks and the approval rules all apply. Whether a run or a
-- disposal is in force is read from its voucher every time (draft, waiting, posted; discarded or reversed means it is void), so
-- nothing here can disagree with the books about it.
--
-- The income-tax rates are not kept here: they are rules of the registry (ga_tax_rules, rule keys IN.ITDEP.*), proposed with their
-- sources and used only once a second person has reviewed them.
--
-- The conventions are the core migration's (20261120120000_general_accounting_core.sql): INTEGER identities, book_id on every row,
-- money NUMERIC(18,2) and never NaN, dates 'YYYY-MM-DD' TEXT with the format CHECK, who did a thing a bare users.id (*_by_id) and the
-- name as it was (*_by), a row kept in its own book by a composite foreign key onto its parent's (id, book_id). Row-level security on,
-- every privilege revoked from Supabase's anon and authenticated roles where they exist, the guarded realtime ping on every table.
--
-- NOT applied to any remote database: local preview only until Anik says so.
--
-- Mirrored locally by server/src/db.js init(), which replays it after the earlier General Accounting migrations — so it must
-- stay idempotent: CREATE … IF NOT EXISTS for every table and index.
--
-- LOCKS: new tables only; each locks the tables it references (ga_books, ga_ledgers, ga_vouchers) for the length of its CREATE.
set local lock_timeout = '1s';

-- ─── Categories: the book's depreciation policy per kind of asset ─────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_asset_categories (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  code TEXT NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,19}$'),
  name TEXT NOT NULL CHECK (btrim(name) <> ''),
  method TEXT NOT NULL CHECK (method IN ('slm', 'wdv')),
  rate NUMERIC(7,4) CHECK (rate > 0 AND rate <= 100 AND rate <> 'NaN'::numeric),          -- WDV: percent a year
  life_months INTEGER CHECK (life_months BETWEEN 1 AND 1200),                            -- SLM: the useful life
  salvage_pct NUMERIC(7,4) NOT NULL DEFAULT 0 CHECK (salvage_pct >= 0 AND salvage_pct <= 100 AND salvage_pct <> 'NaN'::numeric),
  asset_ledger_id INTEGER NOT NULL,          -- the cost goes here (a Fixed Assets ledger)
  accum_ledger_id INTEGER,                   -- accumulated depreciation; NULL credits the asset ledger itself (Tally's net way)
  expense_ledger_id INTEGER NOT NULL,        -- the depreciation charge
  gain_ledger_id INTEGER,                    -- profit on a sale
  loss_ledger_id INTEGER,                    -- loss on a sale or discard
  it_block_key TEXT CHECK (it_block_key ~ '^[A-Z]{2}(\.[A-Z0-9_]{1,40}){1,6}$'),        -- the income-tax block's rule key
  active BOOLEAN NOT NULL DEFAULT true,
  notes TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (book_id, code),
  UNIQUE (id, book_id),                      -- the target of ga_assets_category_book_fk
  CONSTRAINT ga_asset_categories_method_terms CHECK ((method = 'wdv' AND rate IS NOT NULL) OR (method = 'slm' AND life_months IS NOT NULL)),
  CONSTRAINT ga_asset_categories_asset_ledger_fk FOREIGN KEY (asset_ledger_id, book_id) REFERENCES ga_ledgers (id, book_id),
  CONSTRAINT ga_asset_categories_accum_ledger_fk FOREIGN KEY (accum_ledger_id, book_id) REFERENCES ga_ledgers (id, book_id),
  CONSTRAINT ga_asset_categories_expense_ledger_fk FOREIGN KEY (expense_ledger_id, book_id) REFERENCES ga_ledgers (id, book_id),
  CONSTRAINT ga_asset_categories_gain_ledger_fk FOREIGN KEY (gain_ledger_id, book_id) REFERENCES ga_ledgers (id, book_id),
  CONSTRAINT ga_asset_categories_loss_ledger_fk FOREIGN KEY (loss_ledger_id, book_id) REFERENCES ga_ledgers (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_asset_categories_asset_ledger ON ga_asset_categories (asset_ledger_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_asset_categories_accum_ledger ON ga_asset_categories (accum_ledger_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_asset_categories_expense_ledger ON ga_asset_categories (expense_ledger_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_asset_categories_gain_ledger ON ga_asset_categories (gain_ledger_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_asset_categories_loss_ledger ON ga_asset_categories (loss_ledger_id, book_id);

-- ─── The register ───────────────────────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_assets (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  code TEXT NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9/_.-]{0,29}$'),
  name TEXT NOT NULL CHECK (btrim(name) <> ''),
  category_id INTEGER NOT NULL,
  parent_id INTEGER REFERENCES ga_assets(id),                -- an addition to another asset (an upgrade, a part)
  serial_no TEXT,
  location TEXT,                                             -- where it is now (a transfer moves it)
  dims JSONB NOT NULL DEFAULT '{}'::jsonb                    -- its departments now, { "<dimension id>": <value id> }
    CONSTRAINT ga_assets_dims_object CHECK (jsonb_typeof(dims) = 'object'),
  vendor_ledger_id INTEGER,
  vendor_name TEXT,
  source_voucher_id INTEGER,                                 -- the posted purchase or journal voucher it came from, and its line
  source_line_no SMALLINT CHECK (source_line_no >= 1),
  purchase_date TEXT NOT NULL CHECK (purchase_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  put_to_use_date TEXT CHECK (put_to_use_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),   -- NULL: not in use yet, so no depreciation
  cost NUMERIC(18,2) NOT NULL CHECK (cost > 0 AND cost <> 'NaN'::numeric),
  salvage NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (salvage >= 0 AND salvage <> 'NaN'::numeric),
  method TEXT NOT NULL CHECK (method IN ('slm', 'wdv')),
  rate NUMERIC(7,4) CHECK (rate > 0 AND rate <= 100 AND rate <> 'NaN'::numeric),
  life_months INTEGER CHECK (life_months BETWEEN 1 AND 1200),
  opening_accum NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (opening_accum >= 0 AND opening_accum <> 'NaN'::numeric),
  dep_charged_to TEXT CHECK (dep_charged_to ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),       -- the opening covers depreciation to this day
  it_block_key TEXT CHECK (it_block_key ~ '^[A-Z]{2}(\.[A-Z0-9_]{1,40}){1,6}$'),     -- NULL: the category's block
  it_cost NUMERIC(18,2) CHECK (it_cost >= 0 AND it_cost <> 'NaN'::numeric),          -- NULL: the cost (actual cost for income tax)
  notes TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (book_id, code),
  UNIQUE (id, book_id),                      -- the target of the transfers', run lines' and disposals' composite keys
  CONSTRAINT ga_assets_category_book_fk FOREIGN KEY (category_id, book_id) REFERENCES ga_asset_categories (id, book_id),
  CONSTRAINT ga_assets_vendor_ledger_fk FOREIGN KEY (vendor_ledger_id, book_id) REFERENCES ga_ledgers (id, book_id),
  CONSTRAINT ga_assets_source_voucher_fk FOREIGN KEY (source_voucher_id, book_id) REFERENCES ga_vouchers (id, book_id),
  CONSTRAINT ga_assets_source_pair CHECK ((source_voucher_id IS NULL) = (source_line_no IS NULL)),
  CONSTRAINT ga_assets_salvage_within_cost CHECK (salvage <= cost),
  CONSTRAINT ga_assets_opening_within CHECK (opening_accum <= cost - salvage),
  CONSTRAINT ga_assets_opening_dated CHECK (opening_accum = 0 OR dep_charged_to IS NOT NULL),
  CONSTRAINT ga_assets_method_terms CHECK ((method = 'wdv' AND rate IS NOT NULL) OR (method = 'slm' AND life_months IS NOT NULL)),
  CONSTRAINT ga_assets_use_after_purchase CHECK (put_to_use_date IS NULL OR put_to_use_date >= purchase_date)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_assets_category ON ga_assets (category_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_assets_parent_id ON ga_assets (parent_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_assets_vendor_ledger ON ga_assets (vendor_ledger_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_assets_source_voucher ON ga_assets (source_voucher_id, book_id);

-- ─── Transfers between locations and departments ─────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_asset_transfers (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  asset_id INTEGER NOT NULL,
  transfer_date TEXT NOT NULL CHECK (transfer_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),   -- in its new place from this day on
  from_location TEXT,
  to_location TEXT,
  from_dims JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT ga_asset_transfers_from_dims_object CHECK (jsonb_typeof(from_dims) = 'object'),
  to_dims JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT ga_asset_transfers_to_dims_object CHECK (jsonb_typeof(to_dims) = 'object'),
  reason TEXT NOT NULL CHECK (btrim(reason) <> ''),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_asset_transfers_asset_book_fk FOREIGN KEY (asset_id, book_id) REFERENCES ga_assets (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_asset_transfers_asset ON ga_asset_transfers (asset_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_asset_transfers_book_id ON ga_asset_transfers (book_id, asset_id, transfer_date);
-- One move a day: the departments an asset sat in on any day are then never in doubt.
CREATE UNIQUE INDEX IF NOT EXISTS ga_asset_transfers_one_a_day ON ga_asset_transfers (asset_id, transfer_date);

-- ─── Book depreciation runs ─────────────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_dep_runs (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  period_from TEXT NOT NULL CHECK (period_from ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  period_to TEXT NOT NULL CHECK (period_to ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  frequency TEXT NOT NULL CHECK (frequency IN ('month', 'quarter', 'half_year', 'year', 'custom')),
  voucher_id INTEGER NOT NULL,               -- the draft journal it made; its status is the run's
  total NUMERIC(18,2) NOT NULL CHECK (total > 0 AND total <> 'NaN'::numeric),
  asset_count INTEGER NOT NULL CHECK (asset_count >= 1),
  lines_fingerprint TEXT NOT NULL,           -- the journal's lines as made, to tell a journal edited since
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (voucher_id),
  UNIQUE (id, book_id),                      -- the target of ga_dep_run_lines_run_book_fk
  CONSTRAINT ga_dep_runs_window CHECK (period_to >= period_from),
  CONSTRAINT ga_dep_runs_voucher_book_fk FOREIGN KEY (voucher_id, book_id) REFERENCES ga_vouchers (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_ga_dep_runs_book_period ON ga_dep_runs (book_id, period_from, period_to);

CREATE TABLE IF NOT EXISTS ga_dep_run_lines (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  run_id INTEGER NOT NULL,
  asset_id INTEGER NOT NULL,
  seg_from TEXT NOT NULL CHECK (seg_from ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  seg_to TEXT NOT NULL CHECK (seg_to ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  days INTEGER NOT NULL CHECK (days >= 1),
  amount NUMERIC(18,2) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'::numeric),
  dims JSONB NOT NULL DEFAULT '{}'::jsonb CONSTRAINT ga_dep_run_lines_dims_object CHECK (jsonb_typeof(dims) = 'object'),
  expense_ledger_id INTEGER NOT NULL,
  credit_ledger_id INTEGER NOT NULL,         -- accumulated depreciation, or the asset ledger when the category keeps none
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_dep_run_lines_window CHECK (seg_to >= seg_from),
  CONSTRAINT ga_dep_run_lines_run_book_fk FOREIGN KEY (run_id, book_id) REFERENCES ga_dep_runs (id, book_id),
  CONSTRAINT ga_dep_run_lines_asset_book_fk FOREIGN KEY (asset_id, book_id) REFERENCES ga_assets (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_dep_run_lines_run ON ga_dep_run_lines (run_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_dep_run_lines_asset ON ga_dep_run_lines (asset_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_dep_run_lines_book_id ON ga_dep_run_lines (book_id, asset_id);

-- ─── Disposals ──────────────────────────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_asset_disposals (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  asset_id INTEGER NOT NULL,
  disposal_date TEXT NOT NULL CHECK (disposal_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),   -- the first day it is no longer the business's
  kind TEXT NOT NULL CHECK (kind IN ('sale', 'discard', 'destroyed')),
  proceeds NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (proceeds >= 0 AND proceeds <> 'NaN'::numeric),   -- with any scrap value
  proceeds_ledger_id INTEGER,
  cost NUMERIC(18,2) NOT NULL CHECK (cost > 0 AND cost <> 'NaN'::numeric),
  booked_accum NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (booked_accum >= 0 AND booked_accum <> 'NaN'::numeric),
  catch_up NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (catch_up >= 0 AND catch_up <> 'NaN'::numeric),   -- depreciation no run charged
  gain_loss NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (gain_loss <> 'NaN'::numeric),                   -- profit (+) or loss (−)
  voucher_id INTEGER NOT NULL,
  reason TEXT,
  lines_fingerprint TEXT NOT NULL,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (voucher_id),
  CONSTRAINT ga_asset_disposals_proceeds_ledger CHECK (proceeds = 0 OR proceeds_ledger_id IS NOT NULL),
  CONSTRAINT ga_asset_disposals_asset_book_fk FOREIGN KEY (asset_id, book_id) REFERENCES ga_assets (id, book_id),
  CONSTRAINT ga_asset_disposals_voucher_book_fk FOREIGN KEY (voucher_id, book_id) REFERENCES ga_vouchers (id, book_id),
  CONSTRAINT ga_asset_disposals_proceeds_ledger_fk FOREIGN KEY (proceeds_ledger_id, book_id) REFERENCES ga_ledgers (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_asset_disposals_asset ON ga_asset_disposals (asset_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_asset_disposals_proceeds_ledger ON ga_asset_disposals (proceeds_ledger_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_asset_disposals_book_id ON ga_asset_disposals (book_id, disposal_date);

-- ─── Income-tax block openings ──────────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_asset_it_openings (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  block_key TEXT NOT NULL CHECK (block_key ~ '^[A-Z]{2}(\.[A-Z0-9_]{1,40}){1,6}$'),
  tax_year_start TEXT NOT NULL CHECK (tax_year_start ~ '^[0-9]{4}-04-01$'),
  opening_wdv NUMERIC(18,2) NOT NULL CHECK (opening_wdv >= 0 AND opening_wdv <> 'NaN'::numeric),
  source_note TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (book_id, block_key, tax_year_start)
);

-- Row-level security, as the core migration: on, with no policies, and the Supabase API roles revoked where they exist
-- (a local database has neither).
alter table ga_asset_categories enable row level security;
alter table ga_assets enable row level security;
alter table ga_asset_transfers enable row level security;
alter table ga_dep_runs enable row level security;
alter table ga_dep_run_lines enable row level security;
alter table ga_asset_disposals enable row level security;
alter table ga_asset_it_openings enable row level security;
do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke all on table ga_asset_categories, ga_assets, ga_asset_transfers, ga_dep_runs, ga_dep_run_lines, ga_asset_disposals,
      ga_asset_it_openings from anon;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke all on table ga_asset_categories, ga_assets, ga_asset_transfers, ga_dep_runs, ga_dep_run_lines, ga_asset_disposals,
      ga_asset_it_openings from authenticated;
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
    'ga_asset_categories', 'ga_assets', 'ga_asset_transfers', 'ga_dep_runs', 'ga_dep_run_lines', 'ga_asset_disposals',
    'ga_asset_it_openings'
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
