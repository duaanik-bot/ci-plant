-- GENERAL ACCOUNTING — Tally's items, invoice lines and Sales Orders through the import (design
-- docs/superpowers/specs/2026-11-27-ga-tally-items-orders-design.md §8; plan docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md
-- Task 1). The Migration pipeline learns two more purposes and the inventory side of a voucher:
--
--   ga_import_items      (new) a staged Tally stock item, stock group or unit of an 'items' import, with the item's use counted from the
--                        same file's vouchers (which parties it was sold to or bought from, and on how many lines)
--   ga_import_orders     (new) a staged Tally order of an 'orders' import: one per party and order number, with its source entries,
--                        its lines (and Tally's pre-closures) and the GA sales order it became
--
-- The columns added:
--   ga_imports.purpose          gains 'items' and 'orders'
--   ga_import_vouchers          inventory (the entry's item lines as Tally wrote them), header (bill-to, ship-to, dispatch-from, transport,
--                               references, the IRN and e-way bills) and came_as ('form' through the bill form, 'voucher' as a plain
--                               voucher with the accounts only)
--   ga_import_maps              two more kinds, 'item' (a Tally stock item by GUID) and 'party' (a Tally party by name), each with a decision
--                               (match, add, ledger_lines, and for a party unlinked), its ERP target named by bare id, whether a person
--                               checked it, who and when, and why it was made
--   ga_sales_orders             a source pair (source_type, source_key), the Tally entries an order came from and their fingerprint, so a
--                               re-run finds the order and a change in Tally is said, never applied
--
-- The conventions are the core migration's (20261120120000_general_accounting_core.sql): INTEGER identities; book_id on every row; dates
-- 'YYYY-MM-DD' TEXT with the format CHECK; who did a thing a bare users.id (*_by_id) and the name as it was (*_by). A row that must stay in its
-- own book points at its parent through the parent's (id, book_id). An ERP master (customers, vendors, products, materials, tools) is named
-- by its bare id, never by a key: General Accounting reads the ERP's masters and writes none of them. Row-level security is on for every
-- new table, with no policies, and every privilege is revoked from Supabase's anon and authenticated roles where they exist. Every new table
-- carries the guarded realtime ping, and is listed in client/src/lib/general-accounting/tables.js GA_SLICE_TABLES.
--
-- NOT applied to any remote database: local preview only until Anik says so.
--
-- Mirrored locally by server/src/db.js init(), which replays it after own invoicing's (20261123120000_ga_trade.sql) — so it must stay
-- idempotent: CREATE … IF NOT EXISTS, ADD COLUMN IF NOT EXISTS, a constraint dropped IF EXISTS and added again, triggers CREATE OR REPLACE.
--
-- LOCKS: ADD COLUMN on ga_import_vouchers, ga_import_maps and ga_sales_orders (each with a constant default or none: no rewrite); the
-- constraints dropped and added again on ga_imports and ga_import_maps validate their rows under the short lock; the new tables lock their
-- parents (ga_books, ga_imports, ga_sales_orders) for the length of the CREATE.
set local lock_timeout = '1s';

-- ─── The purposes ─────────────────────────────────────────────────────────────

ALTER TABLE ga_imports DROP CONSTRAINT IF EXISTS ga_imports_purpose_check,
  ADD CONSTRAINT ga_imports_purpose_check CHECK (purpose IN ('opening', 'parallel_tb', 'masters', 'vouchers', 'items', 'orders'));

-- ─── A staged voucher's inventory side ────────────────────────────────────────

ALTER TABLE ga_import_vouchers ADD COLUMN IF NOT EXISTS inventory JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(inventory) = 'array');
ALTER TABLE ga_import_vouchers ADD COLUMN IF NOT EXISTS header JSONB CHECK (header IS NULL OR jsonb_typeof(header) = 'object');
ALTER TABLE ga_import_vouchers ADD COLUMN IF NOT EXISTS came_as TEXT CHECK (came_as IN ('form', 'voucher'));

-- ─── The remembered map: items and parties ────────────────────────────────────

ALTER TABLE ga_import_maps ADD COLUMN IF NOT EXISTS target_item_source TEXT CHECK (target_item_source IN ('product', 'material', 'tool'));
ALTER TABLE ga_import_maps ADD COLUMN IF NOT EXISTS target_item_id INTEGER;          -- the ERP item's id, bare
ALTER TABLE ga_import_maps ADD COLUMN IF NOT EXISTS target_party_type TEXT CHECK (target_party_type IN ('customer', 'vendor'));
ALTER TABLE ga_import_maps ADD COLUMN IF NOT EXISTS target_party_id INTEGER;         -- the ERP customer's or vendor's id, bare
ALTER TABLE ga_import_maps ADD COLUMN IF NOT EXISTS decision TEXT CHECK (decision IN ('match', 'add', 'ledger_lines', 'unlinked'));
ALTER TABLE ga_import_maps ADD COLUMN IF NOT EXISTS checked BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE ga_import_maps ADD COLUMN IF NOT EXISTS checked_by_id INTEGER;
ALTER TABLE ga_import_maps ADD COLUMN IF NOT EXISTS checked_by TEXT;
ALTER TABLE ga_import_maps ADD COLUMN IF NOT EXISTS checked_at TIMESTAMPTZ;
ALTER TABLE ga_import_maps ADD COLUMN IF NOT EXISTS reason TEXT CHECK (length(reason) <= 300);

-- The kind check is the column's own, so Postgres named it ga_import_maps_kind_check (20261120138000_ga_intake.sql declares it inline).
ALTER TABLE ga_import_maps DROP CONSTRAINT IF EXISTS ga_import_maps_kind_check,
  ADD CONSTRAINT ga_import_maps_kind_check CHECK (kind IN ('voucher_type', 'ledger', 'group', 'item', 'party'));

-- Each kind its own target. The three old kinds keep exactly one target, and no decision. An item or a party has a decision: a match names
-- its ERP target; an add may carry one (filled when the ERP-side loader's result comes back); ledger_lines and unlinked carry none. An item
-- never takes a party target, and a party never an item target; unlinked is a party's only.
ALTER TABLE ga_import_maps DROP CONSTRAINT IF EXISTS ga_import_maps_one_target,
  ADD CONSTRAINT ga_import_maps_one_target CHECK (
    (kind IN ('voucher_type', 'ledger', 'group') AND decision IS NULL
      AND target_item_source IS NULL AND target_item_id IS NULL AND target_party_type IS NULL AND target_party_id IS NULL
      AND ((kind = 'voucher_type' AND target_type IS NOT NULL AND target_ledger_id IS NULL AND target_group_id IS NULL)
        OR (kind = 'ledger' AND target_type IS NULL AND target_ledger_id IS NOT NULL AND target_group_id IS NULL)
        OR (kind = 'group' AND target_type IS NULL AND target_ledger_id IS NULL AND target_group_id IS NOT NULL)))
    OR (kind = 'item' AND target_type IS NULL AND target_ledger_id IS NULL AND target_group_id IS NULL
      AND target_party_type IS NULL AND target_party_id IS NULL
      AND ((decision = 'match' AND target_item_source IS NOT NULL AND target_item_id IS NOT NULL)
        OR (decision = 'add' AND (target_item_source IS NULL) = (target_item_id IS NULL))
        OR (decision = 'ledger_lines' AND target_item_source IS NULL AND target_item_id IS NULL)))
    OR (kind = 'party' AND target_type IS NULL AND target_ledger_id IS NULL AND target_group_id IS NULL
      AND target_item_source IS NULL AND target_item_id IS NULL
      AND ((decision = 'match' AND target_party_type IS NOT NULL AND target_party_id IS NOT NULL)
        OR (decision = 'add' AND (target_party_type IS NULL) = (target_party_id IS NULL))
        OR (decision IN ('ledger_lines', 'unlinked') AND target_party_type IS NULL AND target_party_id IS NULL))));

-- ─── A sales order's source ───────────────────────────────────────────────────

ALTER TABLE ga_sales_orders ADD COLUMN IF NOT EXISTS source_type TEXT CHECK (source_type IN ('tally', 'sheet'));
ALTER TABLE ga_sales_orders ADD COLUMN IF NOT EXISTS source_key TEXT CHECK (btrim(source_key) <> '' AND length(source_key) <= 200);
ALTER TABLE ga_sales_orders ADD COLUMN IF NOT EXISTS source_entries JSONB CHECK (source_entries IS NULL OR jsonb_typeof(source_entries) = 'array');
ALTER TABLE ga_sales_orders ADD COLUMN IF NOT EXISTS source_fingerprint TEXT CHECK (length(source_fingerprint) <= 64);
-- A source is a pair: a type with its key, or neither.
ALTER TABLE ga_sales_orders DROP CONSTRAINT IF EXISTS ga_sales_orders_source_pair,
  ADD CONSTRAINT ga_sales_orders_source_pair CHECK ((source_type IS NULL) = (source_key IS NULL));
-- One live order per source in a book: a re-run finds it; a cancelled one frees the source for the next.
CREATE UNIQUE INDEX IF NOT EXISTS ga_sales_orders_one_source ON ga_sales_orders (book_id, source_type, source_key)
  WHERE source_key IS NOT NULL AND status <> 'cancelled';

-- ─── Staged items, groups and units ───────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_import_items (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  import_id INTEGER NOT NULL REFERENCES ga_imports(id),
  row_no INTEGER NOT NULL CHECK (row_no >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('stock_item', 'stock_group', 'unit')),
  source_key TEXT NOT NULL CHECK (btrim(source_key) <> '' AND length(source_key) <= 100),   -- Tally's GUID, else 'name:' + the name as matching reads it
  name TEXT CHECK (length(name) <= 200),                     -- as the file spells it; a row without one is staged and refused (NO_NAME)
  parent_name TEXT CHECK (length(parent_name) <= 200),       -- the stock group an item or group sits under
  details JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  usage JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(usage) = 'object'),
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error', 'skipped', 'imported')),
  problems JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(problems) = 'array'),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ga_import_items_import_status ON ga_import_items (import_id, status);
CREATE INDEX IF NOT EXISTS idx_ga_import_items_book_key ON ga_import_items (book_id, kind, source_key);

-- ─── Staged orders ────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_import_orders (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  import_id INTEGER NOT NULL REFERENCES ga_imports(id),
  row_no INTEGER NOT NULL CHECK (row_no >= 1),
  source_key TEXT NOT NULL CHECK (btrim(source_key) <> '' AND length(source_key) <= 200),   -- the party's Tally name and the order number, normalised
  party_name TEXT CHECK (length(party_name) <= 200),
  order_no TEXT NOT NULL CHECK (btrim(order_no) <> '' AND length(order_no) <= 60),
  order_date TEXT NOT NULL CHECK (order_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  due_date TEXT CHECK (due_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  our_ref TEXT CHECK (length(our_ref) <= 100),
  narration TEXT CHECK (length(narration) <= 2000),
  fingerprint TEXT CHECK (length(fingerprint) <= 64),        -- SHA-256 of its entries' GUIDs and its lines, as the order keeps it
  entries JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(entries) = 'array'),
  lines JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(lines) = 'array'),
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error', 'duplicate', 'skipped', 'imported')),
  problems JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(problems) = 'array'),
  order_id INTEGER,                                          -- the GA sales order it became
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_import_orders_order_book_fk FOREIGN KEY (order_id, book_id) REFERENCES ga_sales_orders (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_ga_import_orders_import_status ON ga_import_orders (import_id, status);
CREATE INDEX IF NOT EXISTS idx_ga_import_orders_book_key ON ga_import_orders (book_id, source_key);
CREATE INDEX IF NOT EXISTS idx_fk_ga_import_orders_order ON ga_import_orders (order_id, book_id);

-- ─── Guards ───────────────────────────────────────────────────────────────────

create or replace trigger ga_no_truncate before truncate on ga_import_items for each statement execute function ga_no_truncate();
create or replace trigger ga_no_truncate before truncate on ga_import_orders for each statement execute function ga_no_truncate();

-- Row-level security, as the core migration: on, with no policies, and the Supabase API roles revoked where they exist.
alter table ga_import_items enable row level security;
alter table ga_import_orders enable row level security;
do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke all on table ga_import_items, ga_import_orders from anon;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke all on table ga_import_items, ga_import_orders from authenticated;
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
  foreach target_table in array array['ga_import_items', 'ga_import_orders'] loop
    execute pg_catalog.format(
      'create or replace trigger ci_erp_realtime_ping after insert or update or delete on public.%I for each row execute function public.ci_erp_realtime_ping()',
      target_table);
    execute pg_catalog.format(
      'create or replace trigger ci_erp_realtime_ping_truncate after truncate on public.%I for each statement execute function public.ci_erp_realtime_ping()',
      target_table);
  end loop;
end
$$;
