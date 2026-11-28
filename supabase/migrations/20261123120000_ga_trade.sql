-- GENERAL ACCOUNTING — its own invoicing (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.1, §8.19; plan
-- docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 1): sales orders of its own, and sales invoices, credit and debit notes and
-- purchase bills with item lines, every item and party read from the ERP's masters and none of the ERP's transactions touched.
--
--   ga_party_addresses       one or more addresses per party ledger: a label, the name as printed, two address lines, the place, the PIN,
--                            the state, a GSTIN (one in another state covers a party registered in more than one), a phone and an e-mail,
--                            the default-for-billing and default-for-shipping marks (one each per ledger, among its active addresses)
--   ga_item_defaults         per book, the HSN/SAC, the unit as printed and the UQC of a kind of ERP item: a product type, a material
--                            category or a tool family ('' for a product with no type). No rate: GST rates stay GA's dated rules.
--   ga_item_overrides        per book, the same three for one ERP item, by its bare id
--   ga_item_ledger_rules     per book, the ledger an item line posts to: purpose × supply (either when NULL) × GST rate (any when NULL)
--   ga_sales_orders          GA's own sales orders: the party ledger, the customer's PO number as typed, the dates, the status
--   ga_sales_order_lines     an order's lines: the ERP item as recorded at entry, the quantity, the rate, the quantity closed short
--   ga_arap_lines            one row per line of a receivables/payables form, written from the cleaned form at every save
--   ga_arap_details          one row per form: the bill-to, ship-to, supplier and dispatch-from addresses, the references, the transport
--   ga_arap_detail_updates   the audited dispatch updates made after posting (append-only): what changed, what it was, why
--
-- The form (ga_arap_forms.form) stays the record of what was typed. ga_arap_lines and ga_arap_details are written from that same cleaned
-- form, by the one writer (server/src/ga-trade-rows.js), in the save's own transaction, and freeze with the voucher once it posts
-- (ga_arap_rows_guard, as ga_arap_form_guard freezes the form). A line's GST row is found by (voucher_id, voucher_line_no, tax_kind 'gst'):
-- the build writes one per line. Pending on an order line is computed from the posted, unreversed sales invoices' rows, never stored.
--
-- The columns added: ga_ledgers.gst_follows_goods (a charge ledger, freight outward say, whose line takes the goods' GST rate);
-- ga_arap_settings.bank_details_printed (the bank details as printed on invoices: free text, apart from GA's bank accounts, which keep only
-- an account's last four digits); ga_arap_settings.own_invoicing_from (the first of the month from which GA, not Tally, issues the book's
-- sales invoices, credit notes and debit notes, set only by an admin in Setup › Numbering); ga_vouchers.issued_number (the number a sales
-- invoice imported from Tally was issued with, kept as its voucher number when it posts).
--
-- The conventions are the core migration's (20261120120000_general_accounting_core.sql): INTEGER identities; book_id on every row; money
-- NUMERIC(18,2) never NaN, quantities NUMERIC(18,3), rates NUMERIC(18,4), GST rates NUMERIC(7,4); dates 'YYYY-MM-DD' TEXT with the format
-- CHECK; who did a thing a bare users.id (*_by_id) and the name as it was (*_by). A row that must stay in its own book points at its parent
-- through the parent's (id, book_id). An ERP master (customers, vendors, products, materials, tools) is named by its bare id, never by a key:
-- GA reads the ERP's masters and writes none of them. Row-level security is on for every table, with no policies, and every privilege is
-- revoked from Supabase's anon and authenticated roles where they exist. Every table carries the guarded realtime ping, and is listed in
-- client/src/lib/general-accounting/tables.js GA_SLICE_TABLES.
--
-- NOT applied to any remote database: local preview only until Anik says so.
--
-- Mirrored locally by server/src/db.js init(), which replays it after GSTN's HSN/SAC list's — so it must stay idempotent: CREATE … IF NOT
-- EXISTS, ADD COLUMN IF NOT EXISTS, triggers CREATE OR REPLACE.
--
-- LOCKS: ADD COLUMN on ga_ledgers, ga_arap_settings and ga_vouchers (each with a constant default or none: no rewrite); the new tables lock
-- their parents (ga_books, ga_ledgers, ga_vouchers, ga_arap_forms) for the length of the CREATE.
set local lock_timeout = '1s';

-- ─── Columns on the tables before ─────────────────────────────────────────────

ALTER TABLE ga_ledgers ADD COLUMN IF NOT EXISTS gst_follows_goods BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE ga_arap_settings ADD COLUMN IF NOT EXISTS bank_details_printed TEXT CHECK (length(bank_details_printed) <= 1000);
ALTER TABLE ga_arap_settings ADD COLUMN IF NOT EXISTS own_invoicing_from TEXT CHECK (own_invoicing_from ~ '^[0-9]{4}-[0-9]{2}-01$');
ALTER TABLE ga_vouchers ADD COLUMN IF NOT EXISTS issued_number TEXT
  CHECK (btrim(issued_number) <> '' AND length(issued_number) <= 50);

-- ─── Party addresses ──────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_party_addresses (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  ledger_id INTEGER NOT NULL,
  label TEXT NOT NULL CHECK (btrim(label) <> '' AND length(label) <= 60),
  print_name TEXT CHECK (length(print_name) <= 200),
  line1 TEXT CHECK (length(line1) <= 100),
  line2 TEXT CHECK (length(line2) <= 100),
  place TEXT CHECK (length(place) <= 50),
  pin TEXT CHECK (pin ~ '^[1-9][0-9]{5}$'),
  state_code TEXT CHECK (state_code ~ '^[0-9]{2}$'),
  gstin TEXT CHECK (gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'),
  phone TEXT CHECK (length(phone) <= 20),
  email TEXT CHECK (length(email) <= 200),
  default_billing BOOLEAN NOT NULL DEFAULT false,
  default_shipping BOOLEAN NOT NULL DEFAULT false,
  active BOOLEAN NOT NULL DEFAULT true,
  source TEXT NOT NULL DEFAULT 'ui' CHECK (source IN ('ui', 'erp', 'tally')),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ,
  CONSTRAINT ga_party_addresses_ledger_book_fk FOREIGN KEY (ledger_id, book_id) REFERENCES ga_ledgers (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_party_addresses_book ON ga_party_addresses (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_party_addresses_ledger ON ga_party_addresses (ledger_id, book_id);
CREATE UNIQUE INDEX IF NOT EXISTS ga_party_addresses_one_billing ON ga_party_addresses (ledger_id) WHERE default_billing AND active;
CREATE UNIQUE INDEX IF NOT EXISTS ga_party_addresses_one_shipping ON ga_party_addresses (ledger_id) WHERE default_shipping AND active;

-- ─── Item settings: HSN, unit and UQC by kind and by item; the ledger an item line posts to ──

CREATE TABLE IF NOT EXISTS ga_item_defaults (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  item_source TEXT NOT NULL CHECK (item_source IN ('product', 'material', 'tool')),
  item_kind TEXT NOT NULL DEFAULT '' CHECK (length(item_kind) <= 40),
  hsn_sac TEXT CHECK (hsn_sac ~ '^[0-9]{2,8}$'),
  unit TEXT CHECK (length(unit) <= 20),
  uqc TEXT CHECK (uqc ~ '^[A-Z]{3}$'),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ,
  UNIQUE (book_id, item_source, item_kind)
);

CREATE TABLE IF NOT EXISTS ga_item_overrides (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  item_source TEXT NOT NULL CHECK (item_source IN ('product', 'material', 'tool')),
  item_id INTEGER NOT NULL,                  -- the ERP item's id, bare: GA never keys an ERP master
  hsn_sac TEXT CHECK (hsn_sac ~ '^[0-9]{2,8}$'),
  unit TEXT CHECK (length(unit) <= 20),
  uqc TEXT CHECK (uqc ~ '^[A-Z]{3}$'),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ,
  UNIQUE (book_id, item_source, item_id)
);

CREATE TABLE IF NOT EXISTS ga_item_ledger_rules (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  purpose TEXT NOT NULL CHECK (purpose IN ('sales', 'sales_return', 'purchase', 'purchase_return')),
  supply TEXT CHECK (supply IN ('intra', 'inter')),                                  -- NULL: either
  gst_rate NUMERIC(7,4) CHECK (gst_rate >= 0 AND gst_rate <> 'NaN'::numeric),        -- NULL: any rate
  ledger_id INTEGER NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  notes TEXT CHECK (length(notes) <= 500),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ,
  CONSTRAINT ga_item_ledger_rules_ledger_book_fk FOREIGN KEY (ledger_id, book_id) REFERENCES ga_ledgers (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_item_ledger_rules_book ON ga_item_ledger_rules (book_id, purpose);
CREATE INDEX IF NOT EXISTS idx_fk_ga_item_ledger_rules_ledger ON ga_item_ledger_rules (ledger_id, book_id);
CREATE UNIQUE INDEX IF NOT EXISTS ga_item_ledger_rules_one ON ga_item_ledger_rules (book_id, purpose, COALESCE(supply, ''), COALESCE(gst_rate, -1)) WHERE active;

-- ─── Sales orders ─────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_sales_orders (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  party_ledger_id INTEGER NOT NULL,
  order_no TEXT NOT NULL CHECK (btrim(order_no) <> '' AND length(order_no) <= 60),     -- the customer's PO number, as typed
  order_date TEXT NOT NULL CHECK (order_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  our_ref TEXT CHECK (length(our_ref) <= 100),
  due_date TEXT CHECK (due_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  payment_terms TEXT CHECK (length(payment_terms) <= 200),
  narration TEXT CHECK (length(narration) <= 2000),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'cancelled')),
  status_reason TEXT,
  status_by_id INTEGER,
  status_by TEXT,
  status_at TIMESTAMPTZ,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ,
  UNIQUE (id, book_id),
  CONSTRAINT ga_sales_orders_party_book_fk FOREIGN KEY (party_ledger_id, book_id) REFERENCES ga_ledgers (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_ga_sales_orders_party_no ON ga_sales_orders (book_id, party_ledger_id, lower(order_no));
CREATE INDEX IF NOT EXISTS idx_fk_ga_sales_orders_party ON ga_sales_orders (party_ledger_id, book_id);

CREATE TABLE IF NOT EXISTS ga_sales_order_lines (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  order_id INTEGER NOT NULL,
  line_no INTEGER NOT NULL CHECK (line_no >= 1),
  item_source TEXT NOT NULL CHECK (item_source IN ('product', 'material', 'tool')),
  item_id INTEGER NOT NULL,                  -- the ERP item's id, bare
  item_code TEXT CHECK (length(item_code) <= 60),
  item_name TEXT NOT NULL CHECK (btrim(item_name) <> '' AND length(item_name) <= 200),
  party_item_code TEXT CHECK (length(party_item_code) <= 60),
  description TEXT CHECK (length(description) <= 500),
  qty NUMERIC(18,3) NOT NULL CHECK (qty > 0 AND qty <> 'NaN'::numeric),
  unit TEXT CHECK (length(unit) <= 20),
  uqc TEXT CHECK (uqc ~ '^[A-Z]{3}$'),
  rate NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (rate >= 0 AND rate <> 'NaN'::numeric),
  amount NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (amount >= 0 AND amount <> 'NaN'::numeric),
  hsn_sac TEXT CHECK (hsn_sac ~ '^[0-9]{2,8}$'),
  gst_rate NUMERIC(7,4) CHECK (gst_rate >= 0 AND gst_rate <> 'NaN'::numeric),        -- shown only: the rule's on the order date
  due_date TEXT CHECK (due_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  closed_qty NUMERIC(18,3) NOT NULL DEFAULT 0 CHECK (closed_qty >= 0 AND closed_qty <> 'NaN'::numeric),
  closed_reason TEXT,
  closed_by_id INTEGER,
  closed_by TEXT,
  closed_at TIMESTAMPTZ,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ,
  UNIQUE (order_id, line_no),
  UNIQUE (id, book_id),
  CONSTRAINT ga_sales_order_lines_order_book_fk FOREIGN KEY (order_id, book_id) REFERENCES ga_sales_orders (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_sales_order_lines_order ON ga_sales_order_lines (order_id, book_id);
CREATE INDEX IF NOT EXISTS idx_ga_sales_order_lines_item ON ga_sales_order_lines (book_id, item_source, item_id);

-- ─── The rows of a form: its lines and its details ─────────────────────────────

CREATE TABLE IF NOT EXISTS ga_arap_lines (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  form_id INTEGER NOT NULL REFERENCES ga_arap_forms(id),
  voucher_id INTEGER NOT NULL,
  line_no INTEGER NOT NULL CHECK (line_no >= 1),                  -- the form's line, 1-based
  voucher_line_no INTEGER NOT NULL CHECK (voucher_line_no >= 1),  -- the voucher line it posted as
  kind TEXT NOT NULL CHECK (kind IN ('item', 'ledger')),
  ledger_id INTEGER NOT NULL,                                     -- the ledger it posted to
  item_source TEXT CHECK (item_source IN ('product', 'material', 'tool')),
  item_id INTEGER,                                                -- the ERP item's id, bare
  item_code TEXT CHECK (length(item_code) <= 60),
  item_name TEXT CHECK (length(item_name) <= 200),
  party_item_code TEXT CHECK (length(party_item_code) <= 60),
  erp_missing BOOLEAN NOT NULL DEFAULT false,                     -- a ledger line for an item the ERP doesn't have yet
  description TEXT CHECK (length(description) <= 500),
  hsn_sac TEXT CHECK (hsn_sac ~ '^[0-9]{2,8}$'),
  qty NUMERIC(18,3) CHECK (qty >= 0 AND qty <> 'NaN'::numeric),
  unit TEXT CHECK (length(unit) <= 20),
  uqc TEXT CHECK (uqc ~ '^[A-Z]{3}$'),
  rate NUMERIC(18,4) CHECK (rate >= 0 AND rate <> 'NaN'::numeric),
  taxable NUMERIC(18,2) NOT NULL CHECK (taxable >= 0 AND taxable <> 'NaN'::numeric),
  gst_rate NUMERIC(7,4) NOT NULL DEFAULT 0 CHECK (gst_rate >= 0 AND gst_rate <> 'NaN'::numeric),
  tax_type TEXT CHECK (length(tax_type) <= 20),
  packages TEXT CHECK (length(packages) <= 50),
  order_line_id INTEGER,
  against_line_id INTEGER,
  itc TEXT CHECK (itc IN ('eligible', 'ineligible', 'blocked', 'not_applicable')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (voucher_id, line_no),
  UNIQUE (id, book_id),
  CONSTRAINT ga_arap_lines_item_pair CHECK ((kind = 'item') = (item_source IS NOT NULL AND item_id IS NOT NULL)),
  CONSTRAINT ga_arap_lines_missing_is_ledger CHECK (NOT erp_missing OR kind = 'ledger'),
  CONSTRAINT ga_arap_lines_voucher_book_fk FOREIGN KEY (voucher_id, book_id) REFERENCES ga_vouchers (id, book_id),
  CONSTRAINT ga_arap_lines_ledger_book_fk FOREIGN KEY (ledger_id, book_id) REFERENCES ga_ledgers (id, book_id),
  CONSTRAINT ga_arap_lines_order_line_book_fk FOREIGN KEY (order_line_id, book_id) REFERENCES ga_sales_order_lines (id, book_id),
  CONSTRAINT ga_arap_lines_against_book_fk FOREIGN KEY (against_line_id, book_id) REFERENCES ga_arap_lines (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_arap_lines_form ON ga_arap_lines (form_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_arap_lines_ledger ON ga_arap_lines (ledger_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_arap_lines_order_line ON ga_arap_lines (order_line_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_arap_lines_against ON ga_arap_lines (against_line_id);
CREATE INDEX IF NOT EXISTS idx_ga_arap_lines_item ON ga_arap_lines (book_id, item_source, item_id);

CREATE TABLE IF NOT EXISTS ga_arap_details (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  form_id INTEGER NOT NULL UNIQUE REFERENCES ga_arap_forms(id),
  voucher_id INTEGER NOT NULL UNIQUE,
  bill_to JSONB CHECK (jsonb_typeof(bill_to) = 'object'),
  ship_to JSONB CHECK (jsonb_typeof(ship_to) = 'object'),
  supplier_address JSONB CHECK (jsonb_typeof(supplier_address) = 'object'),
  dispatch_from JSONB CHECK (jsonb_typeof(dispatch_from) = 'object'),          -- NULL: the book's own address
  buyer_order_no TEXT CHECK (length(buyer_order_no) <= 60),
  buyer_order_date TEXT CHECK (buyer_order_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  other_references TEXT CHECK (length(other_references) <= 200),
  payment_terms TEXT CHECK (length(payment_terms) <= 200),
  dispatch_doc_no TEXT CHECK (length(dispatch_doc_no) <= 60),
  dispatched_through TEXT CHECK (length(dispatched_through) <= 100),
  transporter_id TEXT CHECK (length(transporter_id) <= 15),
  transport_mode TEXT CHECK (transport_mode IN ('road', 'rail', 'air', 'ship')),
  vehicle_no TEXT CHECK (length(vehicle_no) <= 20),
  vehicle_type TEXT CHECK (vehicle_type IN ('regular', 'odc')),
  lr_no TEXT CHECK (length(lr_no) <= 30),
  lr_date TEXT CHECK (lr_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  distance_km INTEGER CHECK (distance_km BETWEEN 0 AND 4000),
  destination TEXT CHECK (length(destination) <= 100),
  delivery_terms TEXT CHECK (length(delivery_terms) <= 200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_arap_details_voucher_book_fk FOREIGN KEY (voucher_id, book_id) REFERENCES ga_vouchers (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_arap_details_book ON ga_arap_details (book_id);

CREATE TABLE IF NOT EXISTS ga_arap_detail_updates (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  voucher_id INTEGER NOT NULL,
  changes JSONB NOT NULL CHECK (jsonb_typeof(changes) = 'object'),
  before JSONB NOT NULL CHECK (jsonb_typeof(before) = 'object'),
  reason TEXT NOT NULL CHECK (btrim(reason) <> '' AND length(reason) <= 500),
  source TEXT NOT NULL DEFAULT 'ui' CHECK (source IN ('ui', 'ewb')),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_arap_detail_updates_voucher_book_fk FOREIGN KEY (voucher_id, book_id) REFERENCES ga_vouchers (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_ga_arap_detail_updates_voucher ON ga_arap_detail_updates (voucher_id, id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_arap_detail_updates_book ON ga_arap_detail_updates (book_id);

-- ─── Hard stops: a posted voucher's rows are frozen with it; a dispatch update is kept as made ──
--
-- As ga_arap_form_guard: the voucher a row belongs to (for an UPDATE, the one it leaves and the one it joins) is read FOR SHARE, so a write
-- here waits for a posting in progress and then sees it. Once the voucher is posted, a correction is a reversal and a fresh entry.
create or replace function ga_arap_rows_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  voucher_ids integer[];
  parent record;
begin
  if tg_op = 'INSERT' then
    voucher_ids := array[new.voucher_id];
  elsif tg_op = 'DELETE' then
    voucher_ids := array[old.voucher_id];
  else
    voucher_ids := array[old.voucher_id, new.voucher_id];
  end if;
  for parent in
    select v.number, v.status
      from public.ga_vouchers v
     where v.id = any (voucher_ids)
     order by v.id
       for share
  loop
    if parent.status = 'posted' then
      raise exception using
        message = format('Voucher %s is posted. Its lines and details cannot be changed.', parent.number),
        detail = 'GA_POSTED_IMMUTABLE',
        errcode = 'P0001';
    end if;
  end loop;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

create or replace trigger ga_arap_rows_guard before insert or update or delete on ga_arap_lines
  for each row execute function ga_arap_rows_guard();
create or replace trigger ga_arap_rows_guard before insert or update or delete on ga_arap_details
  for each row execute function ga_arap_rows_guard();

create or replace function ga_arap_detail_updates_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception using
    message = 'A dispatch update is kept as it was made: it is never changed or removed.',
    detail = 'GA_AUDIT_APPEND_ONLY',
    errcode = 'P0001';
end;
$$;

create or replace trigger ga_arap_detail_updates_guard before update or delete on ga_arap_detail_updates
  for each row execute function ga_arap_detail_updates_guard();

create or replace trigger ga_no_truncate before truncate on ga_party_addresses for each statement execute function ga_no_truncate();
create or replace trigger ga_no_truncate before truncate on ga_item_defaults for each statement execute function ga_no_truncate();
create or replace trigger ga_no_truncate before truncate on ga_item_overrides for each statement execute function ga_no_truncate();
create or replace trigger ga_no_truncate before truncate on ga_item_ledger_rules for each statement execute function ga_no_truncate();
create or replace trigger ga_no_truncate before truncate on ga_sales_orders for each statement execute function ga_no_truncate();
create or replace trigger ga_no_truncate before truncate on ga_sales_order_lines for each statement execute function ga_no_truncate();
create or replace trigger ga_no_truncate before truncate on ga_arap_lines for each statement execute function ga_no_truncate();
create or replace trigger ga_no_truncate before truncate on ga_arap_details for each statement execute function ga_no_truncate();
create or replace trigger ga_no_truncate before truncate on ga_arap_detail_updates for each statement execute function ga_no_truncate();

-- Row-level security, as the core migration: on, with no policies, and the Supabase API roles revoked where they exist.
alter table ga_party_addresses enable row level security;
alter table ga_item_defaults enable row level security;
alter table ga_item_overrides enable row level security;
alter table ga_item_ledger_rules enable row level security;
alter table ga_sales_orders enable row level security;
alter table ga_sales_order_lines enable row level security;
alter table ga_arap_lines enable row level security;
alter table ga_arap_details enable row level security;
alter table ga_arap_detail_updates enable row level security;
do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke all on table ga_party_addresses, ga_item_defaults, ga_item_overrides, ga_item_ledger_rules, ga_sales_orders, ga_sales_order_lines,
      ga_arap_lines, ga_arap_details, ga_arap_detail_updates from anon;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke all on table ga_party_addresses, ga_item_defaults, ga_item_overrides, ga_item_ledger_rules, ga_sales_orders, ga_sales_order_lines,
      ga_arap_lines, ga_arap_details, ga_arap_detail_updates from authenticated;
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
  foreach target_table in array array['ga_party_addresses', 'ga_item_defaults', 'ga_item_overrides', 'ga_item_ledger_rules', 'ga_sales_orders', 'ga_sales_order_lines', 'ga_arap_lines', 'ga_arap_details', 'ga_arap_detail_updates'] loop
    execute pg_catalog.format(
      'create or replace trigger ci_erp_realtime_ping after insert or update or delete on public.%I for each row execute function public.ci_erp_realtime_ping()',
      target_table);
    execute pg_catalog.format(
      'create or replace trigger ci_erp_realtime_ping_truncate after truncate on public.%I for each statement execute function public.ci_erp_realtime_ping()',
      target_table);
  end loop;
end
$$;
