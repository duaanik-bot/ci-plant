-- GENERAL ACCOUNTING — Receivables and payables (S2, design 2026-11-20 §8.2): sales and purchase entries, bills on posting, allocations, receipts and payments, aging and party statements.
--
-- This slice's own migration. Only the Receivables and payables slice adds to it: every statement idempotent (CREATE … IF NOT
-- EXISTS, ADD COLUMN IF NOT EXISTS, a trigger created OR REPLACE), every new table with row-level security on, the anon and
-- authenticated roles revoked and the guarded realtime ping, as 20261120130000_ga_extensions.sql does, and every table it adds
-- reported for GA_EXT_TABLES (design §9).
--
--   ga_allocations.undone_by_voucher_id   the reversal that undid an allocation (NULL when a person undid it). An aging or a
--                                         statement as on a day before that reversal counts the allocation as it then stood.
--   ga_tds_certificates                   lower-deduction certificates: a vendor, the TDS rule they are for, the rate the
--                                         certificate allows, its window and its amount limit, and how much of it is used
--                                         (kept by the post hooks, with the posting: + on a post, - on its reversal)
--   ga_arap_forms                         what a person typed on a receivables/payables form (quantities, rates, HSN codes, the
--                                         settlement chosen), beside the draft it built: the form reopens from it and the invoice
--                                         prints from it. Frozen with its voucher once that posts (ga_arap_form_guard).
--   ga_arap_settings                      one row per book: the invoice letterhead's extras (Udyam number, the bank account
--                                         printed, terms), the default interest on overdue bills and the default aging buckets
--   ga_arap_party_terms                   one row per party ledger: its own interest terms and the contact a reminder link uses
--
-- The conventions are the core migration's: INTEGER identities; book_id on every row; money NUMERIC(18,2) never NaN; dates
-- 'YYYY-MM-DD' TEXT with the format CHECK; who did a thing a bare users.id (*_by_id) and the name as it was (*_by). A row that
-- must stay in its own book points at its parent through the parent's (id, book_id).
--
-- NOT applied to any remote database: local preview only until Anik says so.
--
-- Mirrored locally by server/src/db.js init(), which replays it after 20261120130000_ga_extensions.sql and the slices
-- before it — so it must stay idempotent.
set local lock_timeout = '1s';

-- ─── Allocations: which reversal undid one ───────────────────────────────────

ALTER TABLE ga_allocations ADD COLUMN IF NOT EXISTS undone_by_voucher_id INTEGER REFERENCES ga_vouchers(id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_allocations_undone_by_voucher_id ON ga_allocations (undone_by_voucher_id);
CREATE INDEX IF NOT EXISTS idx_ga_allocations_bill_status ON ga_allocations (bill_id, status);
CREATE INDEX IF NOT EXISTS idx_ga_allocations_voucher_status ON ga_allocations (voucher_id, status);

-- ─── Lower-deduction certificates ────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_tds_certificates (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  ledger_id INTEGER NOT NULL,                -- the vendor's ledger
  rule_key TEXT NOT NULL CHECK (btrim(rule_key) <> ''),
  certificate_no TEXT NOT NULL CHECK (btrim(certificate_no) <> ''),
  rate NUMERIC(7,4) NOT NULL CHECK (rate >= 0 AND rate <> 'NaN'::numeric),
  valid_from TEXT NOT NULL CHECK (valid_from ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  valid_to TEXT NOT NULL CHECK (valid_to ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  amount_limit NUMERIC(18,2) NOT NULL CHECK (amount_limit > 0 AND amount_limit <> 'NaN'::numeric),
  consumed NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (consumed >= 0 AND consumed <> 'NaN'::numeric),
  active BOOLEAN NOT NULL DEFAULT true,
  notes TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ,
  CONSTRAINT ga_tds_certificates_window CHECK (valid_to >= valid_from),
  CONSTRAINT ga_tds_certificates_ledger_book_fk FOREIGN KEY (ledger_id, book_id) REFERENCES ga_ledgers (id, book_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ga_tds_certificates_no_key ON ga_tds_certificates (book_id, ledger_id, lower(certificate_no));
CREATE INDEX IF NOT EXISTS idx_fk_ga_tds_certificates_ledger_id ON ga_tds_certificates (ledger_id, book_id);

-- ─── What a receivables/payables form held ───────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_arap_forms (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  voucher_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('sales_invoice', 'credit_note', 'debit_note', 'purchase_bill', 'vendor_debit_note', 'receipt', 'payment')),
  party_ledger_id INTEGER NOT NULL,
  form JSONB NOT NULL CHECK (jsonb_typeof(form) = 'object'),
  settlement TEXT NOT NULL DEFAULT 'none' CHECK (settlement IN ('new_ref', 'auto', 'pick', 'advance', 'on_account', 'none')),
  against_voucher_id INTEGER REFERENCES ga_vouchers(id),       -- the invoice or bill a note is against
  tds_certificate_id INTEGER REFERENCES ga_tds_certificates(id),
  certificate_base NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (certificate_base >= 0 AND certificate_base <> 'NaN'::numeric),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ,
  UNIQUE (voucher_id),
  CONSTRAINT ga_arap_forms_voucher_book_fk FOREIGN KEY (voucher_id, book_id) REFERENCES ga_vouchers (id, book_id),
  CONSTRAINT ga_arap_forms_party_book_fk FOREIGN KEY (party_ledger_id, book_id) REFERENCES ga_ledgers (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_arap_forms_book_id ON ga_arap_forms (book_id, kind);
CREATE INDEX IF NOT EXISTS idx_fk_ga_arap_forms_party ON ga_arap_forms (party_ledger_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_arap_forms_against ON ga_arap_forms (against_voucher_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_arap_forms_certificate ON ga_arap_forms (tds_certificate_id);

-- ─── Per book and per party settings ─────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_arap_settings (
  book_id INTEGER PRIMARY KEY REFERENCES ga_books(id),
  udyam_number TEXT CHECK (udyam_number ~ '^UDYAM-[A-Z]{2}-[0-9]{2}-[0-9]{7}$'),
  msme_category TEXT CHECK (msme_category IN ('micro', 'small', 'medium')),
  invoice_bank_account_id INTEGER REFERENCES ga_bank_accounts(id),
  invoice_terms TEXT,
  invoice_declaration TEXT,
  interest_rate NUMERIC(7,4) CHECK (interest_rate >= 0 AND interest_rate <> 'NaN'::numeric),
  interest_basis TEXT NOT NULL DEFAULT 'simple' CHECK (interest_basis IN ('simple', 'compound')),
  interest_compounding TEXT NOT NULL DEFAULT 'monthly' CHECK (interest_compounding IN ('monthly', 'quarterly', 'yearly')),
  interest_grace_days INTEGER NOT NULL DEFAULT 0 CHECK (interest_grace_days BETWEEN 0 AND 3650),
  ageing_buckets INTEGER[] NOT NULL DEFAULT '{30,60,90}' CHECK (cardinality(ageing_buckets) BETWEEN 1 AND 12),
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_arap_settings_bank ON ga_arap_settings (invoice_bank_account_id);

CREATE TABLE IF NOT EXISTS ga_arap_party_terms (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  ledger_id INTEGER NOT NULL,
  interest_rate NUMERIC(7,4) CHECK (interest_rate >= 0 AND interest_rate <> 'NaN'::numeric),
  interest_basis TEXT CHECK (interest_basis IN ('simple', 'compound')),
  interest_compounding TEXT CHECK (interest_compounding IN ('monthly', 'quarterly', 'yearly')),
  interest_grace_days INTEGER CHECK (interest_grace_days BETWEEN 0 AND 3650),
  contact_phone TEXT CHECK (contact_phone ~ '^[0-9]{10,15}$'),   -- digits only, with the country code: what a wa.me link takes
  contact_email TEXT,
  notes TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ,
  UNIQUE (ledger_id),
  CONSTRAINT ga_arap_party_terms_ledger_book_fk FOREIGN KEY (ledger_id, book_id) REFERENCES ga_ledgers (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_arap_party_terms_book ON ga_arap_party_terms (book_id);

-- ─── Hard stop: a posted voucher's form is frozen with it ────────────────────
--
-- As ga_voucher_tax_guard: the voucher a row belongs to (for an UPDATE, the one it leaves and the one it joins) is read FOR SHARE,
-- so a write here waits for a posting in progress and then sees it. A form is the record of what was typed; once its voucher is
-- posted, a correction is a reversal and a fresh entry, never an edit of the record.
create or replace function ga_arap_form_guard()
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
        message = format('Voucher %s is posted. The form it was entered on cannot be changed.', parent.number),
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

create or replace trigger ga_arap_form_guard before insert or update or delete on ga_arap_forms
  for each row execute function ga_arap_form_guard();
create or replace trigger ga_no_truncate before truncate on ga_arap_forms
  for each statement execute function ga_no_truncate();

-- Row-level security, as the core migration: on, with no policies, and the Supabase API roles revoked where they exist.
alter table ga_tds_certificates enable row level security;
alter table ga_arap_forms enable row level security;
alter table ga_arap_settings enable row level security;
alter table ga_arap_party_terms enable row level security;
do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke all on table ga_tds_certificates, ga_arap_forms, ga_arap_settings, ga_arap_party_terms from anon;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke all on table ga_tds_certificates, ga_arap_forms, ga_arap_settings, ga_arap_party_terms from authenticated;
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
  foreach target_table in array array['ga_tds_certificates', 'ga_arap_forms', 'ga_arap_settings', 'ga_arap_party_terms'] loop
    execute pg_catalog.format(
      'create or replace trigger ci_erp_realtime_ping after insert or update or delete on public.%I for each row execute function public.ci_erp_realtime_ping()',
      target_table);
    execute pg_catalog.format(
      'create or replace trigger ci_erp_realtime_ping_truncate after truncate on public.%I for each statement execute function public.ci_erp_realtime_ping()',
      target_table);
  end loop;
end
$$;
