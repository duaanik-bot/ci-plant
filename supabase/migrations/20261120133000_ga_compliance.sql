-- GENERAL ACCOUNTING — Compliance (S3, design 2026-11-20 §8.3): the tax profile, the rules registry and its seed, tax codes, the compliance calendar and the returns data.
--
-- This slice's own migration. What the Foundation already made (20261120130000_ga_extensions.sql) is used as it is: the tax
-- profile (ga_tax_profiles), the versioned rules (ga_tax_rules), the tax codes (ga_tax_codes), the calendar (ga_compliance_items),
-- the TDS challans (ga_tds_challans) and the connectors (ga_connectors). This file adds what the returns data needs beyond them:
--
--   ga_hsn_codes           the HSN/SAC master: a code, what it is, goods or services, the GST rate rule it takes and its unit
--   ga_gstr2b_imports      a GSTR-2B file the user downloaded from the GST portal and brought in (never fetched from it)
--   ga_gstr2b_lines        that file's documents, as read, for matching against the purchase register
--   ga_ims_actions         accept / reject / pending recorded HERE for an inward document (the portal action is W3, a GSP's)
--   ga_tds_challan_links   which TDS deduction (a ga_voucher_taxes row) was deposited by which challan — by the row's id with
--                          a guard trigger, not a foreign key (see the table)
--   ga_26as_imports        a Form 26AS / AIS file the user downloaded from TRACES or the portal and brought in
--   ga_26as_lines          that file's TDS credits, for matching against the TDS receivable in the books
--
-- and to ga_tax_codes the rate, supply type and section a code stands for (nullable: a code may be a label only), and who changed
-- it last. Two new hard stops. ga_tds_challan_link_guard: a challan link names a posted TDS deduction of its own book (in place of a
-- foreign key, which would stop the Foundation's truncate guard on ga_voucher_taxes from ever answering). And on
-- ga_compliance_items, ga_compliance_filed_guard: a filing is marked filed_confirmed only by a
-- connector of the same book that is configured (ga_connectors.status = 'configured'). The Foundation's CHECK asks only that
-- confirmed_by_integration be set; this asks that it name a real, configured integration, so "filed" can never be claimed by
-- writing a word into a column. No connector is configured in this build, so no filing can be confirmed: a filing made on the
-- portal is recorded as filed_outside, and always shown as recorded by a person.
--
-- The conventions are the core migration's: INTEGER identities, book_id on every row, money NUMERIC(18,2) and never NaN, dates
-- 'YYYY-MM-DD' TEXT with the format CHECK, *_by_id bare users.id and *_by the name as it was, created_* on every row. Row-level
-- security is on for every new table, with no policies, and every privilege is revoked from Supabase's anon and authenticated
-- roles where they exist; each new table carries the guarded realtime ping (as 20261120130000_ga_extensions.sql does). Nothing here
-- points at an ERP table. The tables are reported for GA_EXT_TABLES (design §9).
--
-- NOT applied to any remote database: local preview only until Anik says so.
--
-- Mirrored locally by server/src/db.js init(), which replays it after 20261120130000_ga_extensions.sql and the slices
-- before it — so it must stay idempotent: CREATE … IF NOT EXISTS, ADD COLUMN IF NOT EXISTS, DROP CONSTRAINT IF EXISTS, CREATE OR
-- REPLACE for the functions and the plain triggers.
--
-- LOCKS: the new columns of ga_tax_codes and the triggers on ga_compliance_items and ga_tds_challan_links take those tables' locks
-- for a moment; new tables lock only the tables they reference, for the length of the CREATE; the old foreign key's drop, where an
-- earlier copy made it, locks ga_tds_challan_links and ga_voucher_taxes for a moment.
set local lock_timeout = '1s';

-- ─── Tax codes: what a code stands for ───────────────────────────────────────

ALTER TABLE ga_tax_codes ADD COLUMN IF NOT EXISTS rate NUMERIC(7,4) CHECK (rate >= 0 AND rate <> 'NaN'::numeric);
ALTER TABLE ga_tax_codes ADD COLUMN IF NOT EXISTS supply_type TEXT
  CHECK (supply_type IN ('b2b', 'b2c', 'export', 'sez', 'nil', 'exempt', 'non_gst', 'import', 'rcm'));
ALTER TABLE ga_tax_codes ADD COLUMN IF NOT EXISTS section_code TEXT;
ALTER TABLE ga_tax_codes ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE ga_tax_codes ADD COLUMN IF NOT EXISTS updated_by_id INTEGER;
ALTER TABLE ga_tax_codes ADD COLUMN IF NOT EXISTS updated_by TEXT;
ALTER TABLE ga_tax_codes ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;

-- ─── HSN / SAC master ────────────────────────────────────────────────────────

-- A goods code (HSN, chapters 01 to 98) or a services code (SAC, chapter 99), and the GST rate rule it takes. The rate itself is
-- never here: it is the active version of gst_rule_key (or of a gst_rate rule whose hsn_prefixes cover the code) on the day.
CREATE TABLE IF NOT EXISTS ga_hsn_codes (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  code TEXT NOT NULL CHECK (code ~ '^[0-9]{2,8}$'),
  description TEXT NOT NULL CHECK (btrim(description) <> ''),
  kind TEXT NOT NULL CHECK (kind IN ('goods', 'services')),
  gst_rule_key TEXT,
  uqc TEXT CHECK (uqc ~ '^[A-Z]{3}$'),       -- the unit quantity code of the HSN summary (NOS, KGS, …)
  active BOOLEAN NOT NULL DEFAULT true,
  notes TEXT,
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (book_id, code),
  CONSTRAINT ga_hsn_codes_sac_is_services CHECK ((kind = 'services') = (code ~ '^99'))
);

-- ─── GSTR-2B: the file, and its documents ────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_gstr2b_imports (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  period_key TEXT NOT NULL CHECK (period_key ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),   -- the return period's (last) month
  file_name TEXT,
  file_sha256 TEXT CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  source_format TEXT NOT NULL CHECK (source_format IN ('json', 'xlsx', 'csv')),
  line_count INTEGER NOT NULL DEFAULT 0 CHECK (line_count >= 0),
  status TEXT NOT NULL DEFAULT 'imported' CHECK (status IN ('imported', 'superseded')),
  notes TEXT,
  imported_by_id INTEGER,
  imported_by TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_gstr2b_imports_book_id ON ga_gstr2b_imports (book_id, period_key);

CREATE TABLE IF NOT EXISTS ga_gstr2b_lines (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  import_id INTEGER NOT NULL REFERENCES ga_gstr2b_imports(id),
  row_no INTEGER NOT NULL CHECK (row_no >= 1),
  section TEXT NOT NULL CHECK (section IN ('b2b', 'b2ba', 'cdnr', 'cdnra', 'isd', 'impg', 'other')),
  supplier_gstin TEXT,
  supplier_name TEXT,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('invoice', 'credit_note', 'debit_note')),
  doc_no TEXT NOT NULL CHECK (btrim(doc_no) <> ''),
  doc_date TEXT CHECK (doc_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  doc_value NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (doc_value <> 'NaN'::numeric),
  place_of_supply TEXT CHECK (place_of_supply ~ '^[0-9]{2}$'),
  reverse_charge BOOLEAN NOT NULL DEFAULT false,
  taxable_value NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (taxable_value <> 'NaN'::numeric),
  igst NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (igst <> 'NaN'::numeric),
  cgst NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (cgst <> 'NaN'::numeric),
  sgst NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (sgst <> 'NaN'::numeric),
  cess NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (cess <> 'NaN'::numeric),
  itc_available TEXT NOT NULL DEFAULT 'unknown' CHECK (itc_available IN ('yes', 'no', 'unknown')),
  reason TEXT,
  supplier_period TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_gstr2b_lines_import_id ON ga_gstr2b_lines (import_id, row_no);
CREATE INDEX IF NOT EXISTS idx_fk_ga_gstr2b_lines_book_id ON ga_gstr2b_lines (book_id, supplier_gstin);

-- ─── IMS: the action recorded here for an inward document ────────────────────

-- One row per (book, supplier, document): the latest action. Every change of it writes an audit row with before and after.
CREATE TABLE IF NOT EXISTS ga_ims_actions (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  supplier_gstin TEXT NOT NULL CHECK (supplier_gstin ~ '^[0-9]{2}[0-9A-Z]{13}$'),
  doc_type TEXT NOT NULL CHECK (doc_type IN ('invoice', 'credit_note', 'debit_note')),
  doc_key TEXT NOT NULL CHECK (btrim(doc_key) <> ''),       -- the document number as matched: capitals, letters and digits only
  doc_no TEXT NOT NULL CHECK (btrim(doc_no) <> ''),
  doc_date TEXT CHECK (doc_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  voucher_id INTEGER REFERENCES ga_vouchers(id),
  action TEXT NOT NULL CHECK (action IN ('accept', 'reject', 'pending')),
  itc_reduction TEXT CHECK (itc_reduction IN ('required', 'not_required', 'unknown')),   -- a credit note's question
  reason TEXT,
  recorded_by_id INTEGER,
  recorded_by TEXT,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (book_id, supplier_gstin, doc_type, doc_key)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_ims_actions_voucher_id ON ga_ims_actions (voucher_id);

-- ─── TDS: which challan deposited which deduction ────────────────────────────

-- The deduction is named by its ga_voucher_taxes id WITHOUT a foreign key. A foreign key to ga_voucher_taxes would make
-- Postgres refuse a TRUNCATE of that table with its own error ("cannot truncate a table referenced in a foreign key
-- constraint") before any trigger runs, so the Foundation's truncate guard (ga_no_truncate, GA_NO_TRUNCATE) would never get to
-- say no. What the key kept, ga_tds_challan_link_guard (below) keeps: a link is written only to a TDS deduction (tax_kind 'tds',
-- direction 'payable') of the same book on a posted voucher that is neither reversed nor a reversal. Such a row can never go
-- away under its link: a posted voucher's tax rows cannot be changed or deleted (ga_voucher_tax_guard) and the table cannot be
-- truncated (ga_no_truncate).
CREATE TABLE IF NOT EXISTS ga_tds_challan_links (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  challan_id INTEGER NOT NULL REFERENCES ga_tds_challans(id),
  voucher_tax_id INTEGER NOT NULL,           -- a ga_voucher_taxes id, checked by ga_tds_challan_link_guard
  amount NUMERIC(18,2) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'::numeric),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (voucher_tax_id)                    -- a deduction is deposited by one challan
);
-- A database made by an earlier copy of this file has the foreign key: it goes (the guard below takes its place).
ALTER TABLE ga_tds_challan_links DROP CONSTRAINT IF EXISTS ga_tds_challan_links_voucher_tax_id_fkey;
CREATE INDEX IF NOT EXISTS idx_fk_ga_tds_challan_links_book_id ON ga_tds_challan_links (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_tds_challan_links_challan_id ON ga_tds_challan_links (challan_id);

-- ─── Form 26AS / AIS: the file, and its TDS credits ──────────────────────────

CREATE TABLE IF NOT EXISTS ga_26as_imports (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  fy_label TEXT NOT NULL CHECK (fy_label ~ '^[0-9]{4}-[0-9]{2}$'),
  kind TEXT NOT NULL DEFAULT '26as' CHECK (kind IN ('26as', 'ais')),
  file_name TEXT,
  file_sha256 TEXT CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  source_format TEXT NOT NULL CHECK (source_format IN ('json', 'xlsx', 'csv', 'txt')),
  line_count INTEGER NOT NULL DEFAULT 0 CHECK (line_count >= 0),
  status TEXT NOT NULL DEFAULT 'imported' CHECK (status IN ('imported', 'superseded')),
  notes TEXT,
  imported_by_id INTEGER,
  imported_by TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_26as_imports_book_id ON ga_26as_imports (book_id, fy_label);

CREATE TABLE IF NOT EXISTS ga_26as_lines (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  import_id INTEGER NOT NULL REFERENCES ga_26as_imports(id),
  row_no INTEGER NOT NULL CHECK (row_no >= 1),
  deductor_tan TEXT,
  deductor_name TEXT,
  section_code TEXT,
  txn_date TEXT CHECK (txn_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  amount_paid NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (amount_paid <> 'NaN'::numeric),
  tds_deducted NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (tds_deducted <> 'NaN'::numeric),
  tds_deposited NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (tds_deposited <> 'NaN'::numeric),
  booking_status TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_26as_lines_import_id ON ga_26as_lines (import_id, row_no);
CREATE INDEX IF NOT EXISTS idx_fk_ga_26as_lines_book_id ON ga_26as_lines (book_id);

-- ─── Hard stop: "filed" is confirmed only by a configured integration ───────
--
-- Runs with an empty search_path, so every table in it is named with its schema, as the core's functions are. It looks only at a
-- row that becomes filed_confirmed (or changes the integration that confirms it): every other write passes untouched.
create or replace function ga_compliance_filed_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'filed_confirmed'
     and (tg_op = 'INSERT' or old.status is distinct from new.status
          or old.confirmed_by_integration is distinct from new.confirmed_by_integration) then
    if not exists (select 1 from public.ga_connectors c
                    where c.book_id = new.book_id and c.code = new.confirmed_by_integration and c.status = 'configured') then
      raise exception using
        message = 'A filing is confirmed only by an integration configured for this book. Record a filing made on the government portal as filed outside.',
        detail = 'GA_NOT_INTEGRATED',
        errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

create or replace trigger ga_compliance_filed_guard before insert or update on ga_compliance_items
  for each row execute function ga_compliance_filed_guard();

-- ─── Hard stop: a challan is linked only to a real deduction of its book ────
--
-- In place of a foreign key to ga_voucher_taxes (see ga_tds_challan_links). Empty search_path, tables named with their schema.
-- A write that keeps the deduction and the book as they were passes untouched.
create or replace function ga_tds_challan_link_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and old.voucher_tax_id = new.voucher_tax_id and old.book_id = new.book_id then
    return new;
  end if;
  if not exists (
    select 1
      from public.ga_voucher_taxes t
      join public.ga_vouchers v on v.id = t.voucher_id and v.book_id = t.book_id
     where t.id = new.voucher_tax_id and t.book_id = new.book_id and t.tax_kind = 'tds' and t.direction = 'payable'
       and v.status = 'posted' and v.reversed_by_id is null and v.reversal_of_id is null) then
    raise exception using
      message = 'A challan is linked only to a TDS deduction of this book''s posted vouchers.',
      detail = 'GA_WRONG_BOOK',
      errcode = 'P0001';
  end if;
  return new;
end;
$$;

create or replace trigger ga_tds_challan_link_guard before insert or update on ga_tds_challan_links
  for each row execute function ga_tds_challan_link_guard();

-- Row-level security, as the core migration: on, with no policies, and the Supabase API roles revoked where they exist
-- (a local database has neither).
alter table ga_hsn_codes enable row level security;
alter table ga_gstr2b_imports enable row level security;
alter table ga_gstr2b_lines enable row level security;
alter table ga_ims_actions enable row level security;
alter table ga_tds_challan_links enable row level security;
alter table ga_26as_imports enable row level security;
alter table ga_26as_lines enable row level security;
do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke all on table ga_hsn_codes, ga_gstr2b_imports, ga_gstr2b_lines, ga_ims_actions, ga_tds_challan_links, ga_26as_imports,
      ga_26as_lines from anon;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke all on table ga_hsn_codes, ga_gstr2b_imports, ga_gstr2b_lines, ga_ims_actions, ga_tds_challan_links, ga_26as_imports,
      ga_26as_lines from authenticated;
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
    'ga_hsn_codes', 'ga_gstr2b_imports', 'ga_gstr2b_lines', 'ga_ims_actions', 'ga_tds_challan_links', 'ga_26as_imports', 'ga_26as_lines'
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
