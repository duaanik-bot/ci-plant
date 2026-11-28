-- GENERAL ACCOUNTING EXTENSIONS: the Foundation of the complete module (design 2026-11-20, §6 and §8.0). What every
-- slice builds on: who may do what in more ways (nine roles, a department scope, an expiry, a title), where an audit row
-- came from, the ledger master's tax and credit fields, dimensions on voucher lines, the tax rows of a voucher, bills and
-- their settlement, budgets and recurring journals, the tax profile and the versioned tax rules, the compliance calendar,
-- banking, ERP posting rules and their source links, connectors, documents, comments and tasks, and the staging of
-- Tally voucher and master imports.
--
--   §6.1  changes to ga_access, ga_audit_log, ga_ledgers, ga_voucher_lines, ga_vouchers and ga_imports
--   §6.2  twenty-nine new tables:
--         ga_dimensions, ga_dimension_values                         — departments, branches, projects… and their values
--         ga_tax_rules, ga_tax_profiles, ga_tax_codes                — the law in force, versioned, sourced, reviewed
--         ga_voucher_taxes                                           — GST/TDS/TCS beside the lines that carry the money
--         ga_bills, ga_allocations                                   — the bill-wise sub-ledger
--         ga_budgets, ga_budget_lines, ga_recurring, ga_recurring_runs
--         ga_compliance_items, ga_tds_challans
--         ga_bank_accounts, ga_bank_statements, ga_bank_lines, ga_bank_matches, ga_bank_recons
--         ga_posting_rules, ga_source_links, ga_integration_runs, ga_connectors
--         ga_documents, ga_links, ga_comments, ga_tasks
--         ga_import_vouchers, ga_import_masters
--
-- The conventions are the core migration's (20261120120000_general_accounting_core.sql). Ids are INTEGER identities;
-- book_id points at ga_books; money is NUMERIC(18,2) and never NaN (PostgreSQL's NaN is greater than every number, so a
-- CHECK of `amount > 0` alone lets it through); dates are 'YYYY-MM-DD' TEXT with the format CHECK; who did a thing is a
-- bare users.id (*_by_id, no FK) and the name as it was (*_by). Every row records who made it and when (created_*).
-- Nothing here points at an ERP table. A row that must stay in its own book points at its parent through the parent's
-- (id, book_id), as ga_voucher_lines does: a tax row and its voucher, a bill and its ledger, a bank account and its ledger,
-- a dimension value and its dimension, a document link and its document.
--
-- Two new hard stops, each a trigger raising SQLSTATE P0001 with a GA_ code in DETAIL, as the core's do:
--   ga_voucher_tax_guard   the tax rows of a posted voucher are never added, changed or deleted (as ga_line_guard)
--   ga_comment_guard       a comment is never edited or deleted
-- and both tables refuse TRUNCATE (ga_no_truncate, the core's function).
--
-- Row-level security is on for every new table, with no policies, and every privilege is revoked from Supabase's anon
-- and authenticated roles where they exist; each table carries the guarded realtime ping. All as the core migration does.
--
-- NOT applied to any remote database: local preview only until Anik says so.
--
-- Mirrored locally by server/src/db.js init(), which replays this file after the core — so it must stay idempotent:
-- CREATE … IF NOT EXISTS, ADD COLUMN IF NOT EXISTS, and a widened CHECK dropped (IF EXISTS) and added again under the
-- name PostgreSQL gave the original (ga_access_roles_check, ga_ledgers_party_type_check, ga_imports_purpose_check).
--
-- LOCKS: the three CHECK swaps and the new columns take their tables' ACCESS EXCLUSIVE lock for a moment; new tables lock
-- only the tables they reference, for the length of the CREATE.
set local lock_timeout = '1s';

-- ─── §6.1 Changes to the core tables ──────────────────────────────────────────

-- Who may do what: nine roles (design §7), a scope that limits a grant to the lines tagged with some dimension values,
-- an expiry (an expired grant is no grant), and a title shown beside the name ("External CA").
ALTER TABLE ga_access DROP CONSTRAINT IF EXISTS ga_access_roles_check,
  ADD CONSTRAINT ga_access_roles_check CHECK (cardinality(roles) > 0 AND roles <@ ARRAY['viewer', 'accountant', 'approver', 'admin',
    'owner', 'finance_staff', 'department_head', 'auditor', 'advisor']::text[]);
ALTER TABLE ga_access ADD COLUMN IF NOT EXISTS scope JSONB NOT NULL DEFAULT '{}'::jsonb
  CONSTRAINT ga_access_scope_object CHECK (jsonb_typeof(scope) = 'object');
ALTER TABLE ga_access ADD COLUMN IF NOT EXISTS expires_on TEXT CHECK (expires_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$');
ALTER TABLE ga_access ADD COLUMN IF NOT EXISTS title TEXT;

-- Where an audit row came from: a person on a screen, an automation, an import, an integration, the system, the API.
ALTER TABLE ga_audit_log ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'ui'
  CHECK (source IN ('ui', 'automation', 'import', 'integration', 'system', 'api'));

-- The ledger master's tax, credit and reporting fields, and employee sub-ledgers (party_id is then an HR person id, bare).
ALTER TABLE ga_ledgers DROP CONSTRAINT IF EXISTS ga_ledgers_party_type_check,
  ADD CONSTRAINT ga_ledgers_party_type_check CHECK (party_type IN ('customer', 'vendor', 'employee'));
ALTER TABLE ga_ledgers ADD COLUMN IF NOT EXISTS gstin TEXT;
ALTER TABLE ga_ledgers ADD COLUMN IF NOT EXISTS pan TEXT;
ALTER TABLE ga_ledgers ADD COLUMN IF NOT EXISTS state_code TEXT CHECK (state_code ~ '^[0-9]{2}$');
ALTER TABLE ga_ledgers ADD COLUMN IF NOT EXISTS tds_rule_key TEXT;
ALTER TABLE ga_ledgers ADD COLUMN IF NOT EXISTS credit_days INTEGER CHECK (credit_days >= 0);
ALTER TABLE ga_ledgers ADD COLUMN IF NOT EXISTS credit_limit NUMERIC(18,2) CHECK (credit_limit >= 0 AND credit_limit <> 'NaN'::numeric);
ALTER TABLE ga_ledgers ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE ga_ledgers ADD COLUMN IF NOT EXISTS default_dims JSONB NOT NULL DEFAULT '{}'::jsonb
  CONSTRAINT ga_ledgers_default_dims_object CHECK (jsonb_typeof(default_dims) = 'object');
ALTER TABLE ga_ledgers ADD COLUMN IF NOT EXISTS report_line TEXT;
ALTER TABLE ga_ledgers ADD COLUMN IF NOT EXISTS cash_flow_class TEXT CHECK (cash_flow_class IN ('operating', 'investing', 'financing'));
ALTER TABLE ga_ledgers ADD COLUMN IF NOT EXISTS tax_role TEXT CHECK (tax_role IN ('output_cgst', 'output_sgst', 'output_igst', 'output_cess',
  'input_cgst', 'input_sgst', 'input_igst', 'input_cess', 'rcm_payable', 'tds_payable', 'tds_receivable', 'tcs_payable', 'tcs_receivable'));

-- Dimensions on a voucher line: { "<dimension id>": <value id>, … }. Always an object, {} for none.
ALTER TABLE ga_voucher_lines ADD COLUMN IF NOT EXISTS dims JSONB NOT NULL DEFAULT '{}'::jsonb
  CONSTRAINT ga_voucher_lines_dims_object CHECK (jsonb_typeof(dims) = 'object');
CREATE INDEX IF NOT EXISTS idx_ga_voucher_lines_dims ON ga_voucher_lines USING gin (dims);

-- A text key for a source document (a Tally GUID), held once per book while it is live, as ga_vouchers_one_live_source
-- holds an ERP document's integer id; the allocation plan a settling voucher brings to its bills; the voucher this one
-- re-enters (reverse and re-enter); and the main party, for lists (bare).
ALTER TABLE ga_vouchers ADD COLUMN IF NOT EXISTS source_key TEXT;
ALTER TABLE ga_vouchers ADD COLUMN IF NOT EXISTS allocation_plan JSONB
  CONSTRAINT ga_vouchers_allocation_plan_object CHECK (jsonb_typeof(allocation_plan) = 'object');
ALTER TABLE ga_vouchers ADD COLUMN IF NOT EXISTS replaces_voucher_id INTEGER REFERENCES ga_vouchers(id);
ALTER TABLE ga_vouchers ADD COLUMN IF NOT EXISTS party_ledger_id INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS ga_vouchers_one_live_source_key ON ga_vouchers (book_id, source_type, source_key)
  WHERE source_key IS NOT NULL AND status IN ('submitted', 'posted') AND reversed_by_id IS NULL AND reversal_of_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_fk_ga_vouchers_replaces_voucher_id ON ga_vouchers (replaces_voucher_id);

-- Imports of Tally masters and vouchers, beside the opening balances and the month-end trial balance. NOT VALID because Tally's items and
-- orders (20261127120000_ga_tally_items.sql) widen this check again and validate it, and init() replays this file over their rows at each boot.
ALTER TABLE ga_imports DROP CONSTRAINT IF EXISTS ga_imports_purpose_check,
  ADD CONSTRAINT ga_imports_purpose_check CHECK (purpose IN ('opening', 'parallel_tb', 'masters', 'vouchers')) NOT VALID;

-- ─── §6.2 Dimensions ──────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_dimensions (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  code TEXT NOT NULL CHECK (code ~ '^[A-Z0-9_]{1,20}$'),
  name TEXT NOT NULL CHECK (btrim(name) <> ''),
  kind TEXT NOT NULL CHECK (kind IN ('department', 'branch', 'project', 'site', 'product_line', 'cost_centre', 'custom')),
  required_on TEXT[] NOT NULL DEFAULT '{}' CHECK (required_on <@ ARRAY['income', 'expense', 'asset', 'liability']::text[]),
  active BOOLEAN NOT NULL DEFAULT true,
  sort SMALLINT NOT NULL DEFAULT 0,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (book_id, code),
  UNIQUE (id, book_id)                       -- the target of ga_dimension_values_dimension_book_fk
);

CREATE TABLE IF NOT EXISTS ga_dimension_values (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  dimension_id INTEGER NOT NULL,
  code TEXT NOT NULL CHECK (btrim(code) <> ''),
  name TEXT NOT NULL CHECK (btrim(name) <> ''),
  parent_id INTEGER REFERENCES ga_dimension_values(id),
  owner_user_id INTEGER,                     -- users.id, bare: the department head who owns the value
  active BOOLEAN NOT NULL DEFAULT true,
  notes TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (dimension_id, code),
  CONSTRAINT ga_dimension_values_dimension_book_fk FOREIGN KEY (dimension_id, book_id) REFERENCES ga_dimensions (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_dimension_values_book_id ON ga_dimension_values (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_dimension_values_parent_id ON ga_dimension_values (parent_id);

-- ─── §6.2 Tax: rules, profile, codes ──────────────────────────────────────────

-- Every rate, threshold, due date and applicability, versioned and sourced. Only an active rule drives a calculation,
-- and a rule is active only once someone has reviewed it (maker ≠ checker is the app's rule; the row records who).
CREATE TABLE IF NOT EXISTS ga_tax_rules (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  jurisdiction TEXT NOT NULL DEFAULT 'IN',
  area TEXT NOT NULL CHECK (area IN ('gst_rate', 'gst_supply', 'gst_return', 'einvoice', 'ewaybill', 'itc', 'tds_rate', 'tds_return',
    'tds_deposit', 'tcs_rate', 'calendar', 'other')),
  rule_key TEXT NOT NULL CHECK (btrim(rule_key) <> ''),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  title TEXT NOT NULL,
  params JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(params) = 'object'),
  applicability TEXT NOT NULL,
  effective_from TEXT NOT NULL CHECK (effective_from ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  effective_to TEXT CHECK (effective_to ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  source_title TEXT,
  source_url TEXT,
  source_kind TEXT CHECK (source_kind IN ('official', 'secondary')),
  last_verified_on TEXT CHECK (last_verified_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  verified_by TEXT,
  confidence TEXT CHECK (confidence IN ('verified', 'needs_professional_confirmation')),
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'active', 'rejected', 'retired')),
  proposed_by_id INTEGER,
  proposed_by TEXT,
  proposed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  change_reason TEXT,
  reviewed_by_id INTEGER,
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  review_note TEXT,
  supersedes_id INTEGER REFERENCES ga_tax_rules(id),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (book_id, rule_key, version),
  CONSTRAINT ga_tax_rules_active_reviewed CHECK (status <> 'active' OR reviewed_by_id IS NOT NULL),
  CONSTRAINT ga_tax_rules_window CHECK (effective_to IS NULL OR effective_to >= effective_from)
);
CREATE INDEX IF NOT EXISTS idx_ga_tax_rules_active ON ga_tax_rules (book_id, area, status, effective_from);
CREATE INDEX IF NOT EXISTS idx_fk_ga_tax_rules_supersedes_id ON ga_tax_rules (supersedes_id);

-- One per book: who the business is to the tax departments. Unknowns stay 'unknown' until confirmed.
CREATE TABLE IF NOT EXISTS ga_tax_profiles (
  book_id INTEGER PRIMARY KEY REFERENCES ga_books(id),
  jurisdiction TEXT NOT NULL DEFAULT 'IN',
  legal_name TEXT,
  gstin TEXT,
  pan TEXT,
  tan TEXT,
  state_code TEXT CHECK (state_code ~ '^[0-9]{2}$'),
  gst_filing TEXT NOT NULL DEFAULT 'unknown' CHECK (gst_filing IN ('monthly', 'qrmp', 'unknown')),
  einvoice TEXT NOT NULL DEFAULT 'unknown' CHECK (einvoice IN ('required', 'not_required', 'unknown')),
  tds_deductor TEXT NOT NULL DEFAULT 'unknown' CHECK (tds_deductor IN ('yes', 'no', 'unknown')),
  tcs_collector TEXT NOT NULL DEFAULT 'unknown' CHECK (tcs_collector IN ('yes', 'no', 'unknown')),
  aato_band TEXT,
  notes TEXT,
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ga_tax_codes (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  code TEXT NOT NULL CHECK (btrim(code) <> ''),
  kind TEXT NOT NULL CHECK (kind IN ('gst', 'tds', 'tcs')),
  label TEXT NOT NULL,
  rule_key TEXT,
  default_ledgers JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(default_ledgers) = 'object'),   -- tax_role -> ledger id
  active BOOLEAN NOT NULL DEFAULT true,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (book_id, code)
);

-- ─── §6.2 The tax rows of a voucher ───────────────────────────────────────────

-- GST, TDS or TCS details of a voucher, next to the ledger lines that carry the amounts (line_no names one, or none for a
-- row about the whole voucher). Frozen with the voucher once it posts (ga_voucher_tax_guard, below).
CREATE TABLE IF NOT EXISTS ga_voucher_taxes (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  voucher_id INTEGER NOT NULL,
  book_id INTEGER NOT NULL,                  -- the voucher's book: the composite FK below uses it
  line_no SMALLINT CHECK (line_no >= 1),
  tax_kind TEXT NOT NULL CHECK (tax_kind IN ('gst', 'tds', 'tcs')),
  direction TEXT NOT NULL CHECK (direction IN ('outward', 'inward', 'payable', 'receivable')),
  rule_id INTEGER REFERENCES ga_tax_rules(id),
  rule_key TEXT,
  section_code TEXT,
  hsn_sac TEXT,
  description TEXT,
  taxable_value NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (taxable_value <> 'NaN'::numeric),
  rate NUMERIC(7,4) CHECK (rate <> 'NaN'::numeric),
  cgst NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (cgst <> 'NaN'::numeric),
  sgst NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (sgst <> 'NaN'::numeric),
  igst NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (igst <> 'NaN'::numeric),
  cess NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (cess <> 'NaN'::numeric),
  withheld NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (withheld <> 'NaN'::numeric),
  place_of_supply TEXT CHECK (place_of_supply ~ '^[0-9]{2}$'),
  supply_type TEXT CHECK (supply_type IN ('b2b', 'b2c', 'export', 'sez', 'nil', 'exempt', 'non_gst', 'import', 'rcm')),
  party_gstin TEXT,
  party_pan TEXT,
  deductee_kind TEXT CHECK (deductee_kind IN ('individual_huf', 'company', 'firm', 'other')),
  reverse_charge BOOLEAN NOT NULL DEFAULT false,
  itc_eligibility TEXT NOT NULL DEFAULT 'not_applicable' CHECK (itc_eligibility IN ('eligible', 'ineligible', 'blocked', 'not_applicable')),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_voucher_taxes_voucher_book_fk FOREIGN KEY (voucher_id, book_id) REFERENCES ga_vouchers (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_voucher_taxes_voucher_id ON ga_voucher_taxes (voucher_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_voucher_taxes_rule_id ON ga_voucher_taxes (rule_id);

-- ─── §6.2 Bills and their settlement ──────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_bills (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  ledger_id INTEGER NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('receivable', 'payable')),
  bill_ref TEXT NOT NULL CHECK (btrim(bill_ref) <> ''),
  bill_date TEXT CHECK (bill_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  due_date TEXT CHECK (due_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  amount NUMERIC(18,2) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'::numeric),
  voucher_id INTEGER REFERENCES ga_vouchers(id),             -- the voucher that raised it
  line_no SMALLINT,
  kind TEXT NOT NULL CHECK (kind IN ('invoice', 'bill', 'opening', 'debit_note', 'credit_note', 'advance', 'other')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'settled', 'cancelled')),
  cancelled_by_voucher_id INTEGER REFERENCES ga_vouchers(id),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_bills_ledger_book_fk FOREIGN KEY (ledger_id, book_id) REFERENCES ga_ledgers (id, book_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ga_bills_live_ref_key ON ga_bills (book_id, ledger_id, side, lower(bill_ref)) WHERE status <> 'cancelled';
CREATE INDEX IF NOT EXISTS idx_ga_bills_book_status ON ga_bills (book_id, status, due_date);
CREATE INDEX IF NOT EXISTS idx_fk_ga_bills_ledger_id ON ga_bills (ledger_id, book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_bills_voucher_id ON ga_bills (voucher_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_bills_cancelled_by_voucher_id ON ga_bills (cancelled_by_voucher_id);

CREATE TABLE IF NOT EXISTS ga_allocations (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  bill_id INTEGER NOT NULL REFERENCES ga_bills(id),
  voucher_id INTEGER NOT NULL REFERENCES ga_vouchers(id),    -- the voucher that settles it
  amount NUMERIC(18,2) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'::numeric),
  method TEXT NOT NULL CHECK (method IN ('auto', 'pick', 'import', 'system')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'undone')),
  made_by_id INTEGER,
  made_by TEXT,
  made_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  undone_by_id INTEGER,
  undone_by TEXT,
  undone_at TIMESTAMPTZ,
  undo_reason TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_allocations_book_id ON ga_allocations (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_allocations_bill_id ON ga_allocations (bill_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_allocations_voucher_id ON ga_allocations (voucher_id);

-- ─── §6.2 Budgets and recurring journals ──────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_budgets (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  year_id INTEGER NOT NULL REFERENCES ga_years(id),
  name TEXT NOT NULL CHECK (btrim(name) <> ''),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'approved', 'archived')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  notes TEXT,
  approved_by_id INTEGER,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_budgets_book_id ON ga_budgets (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_budgets_year_id ON ga_budgets (year_id);

CREATE TABLE IF NOT EXISTS ga_budget_lines (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  budget_id INTEGER NOT NULL REFERENCES ga_budgets(id),
  ledger_id INTEGER REFERENCES ga_ledgers(id),
  group_id INTEGER REFERENCES ga_groups(id),
  dims JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(dims) = 'object'),
  month_no SMALLINT NOT NULL CHECK (month_no BETWEEN 1 AND 12),      -- 1 = April
  amount NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (amount <> 'NaN'::numeric),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_budget_lines_ledger_or_group CHECK ((ledger_id IS NULL) <> (group_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_budget_lines_book_id ON ga_budget_lines (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_budget_lines_budget_id ON ga_budget_lines (budget_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_budget_lines_ledger_id ON ga_budget_lines (ledger_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_budget_lines_group_id ON ga_budget_lines (group_id);

CREATE TABLE IF NOT EXISTS ga_recurring (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  name TEXT NOT NULL CHECK (btrim(name) <> ''),
  voucher_type TEXT NOT NULL CHECK (voucher_type IN ('journal', 'receipt', 'payment', 'contra')),
  template JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(template) = 'object'),   -- narration, reference, lines with dims
  frequency TEXT NOT NULL CHECK (frequency IN ('monthly', 'quarterly', 'yearly')),
  day_of_month SMALLINT NOT NULL CHECK (day_of_month BETWEEN 1 AND 31),                 -- 31 = the last day
  start_on TEXT NOT NULL CHECK (start_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  end_on TEXT CHECK (end_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  next_run_on TEXT CHECK (next_run_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  run_mode TEXT NOT NULL DEFAULT 'draft' CHECK (run_mode IN ('draft', 'submit')),
  active BOOLEAN NOT NULL DEFAULT true,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_recurring_book_id ON ga_recurring (book_id);

CREATE TABLE IF NOT EXISTS ga_recurring_runs (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  recurring_id INTEGER NOT NULL REFERENCES ga_recurring(id),
  run_on TEXT NOT NULL CHECK (run_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  voucher_id INTEGER REFERENCES ga_vouchers(id),
  status TEXT NOT NULL CHECK (status IN ('created', 'failed', 'skipped')),
  message TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (recurring_id, run_on)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_recurring_runs_book_id ON ga_recurring_runs (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_recurring_runs_voucher_id ON ga_recurring_runs (voucher_id);

-- ─── §6.2 Compliance ──────────────────────────────────────────────────────────

-- A return or payment that falls due. "Filed" is only ever recorded (filed_outside) unless a connector confirms it.
CREATE TABLE IF NOT EXISTS ga_compliance_items (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  rule_key TEXT NOT NULL,
  rule_id INTEGER REFERENCES ga_tax_rules(id),
  kind TEXT NOT NULL CHECK (btrim(kind) <> ''),            -- 'GSTR-1', 'GSTR-3B', 'Form 140', …
  period_key TEXT NOT NULL CHECK (btrim(period_key) <> ''),
  title TEXT NOT NULL,
  due_on TEXT NOT NULL CHECK (due_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  status TEXT NOT NULL DEFAULT 'upcoming' CHECK (status IN ('upcoming', 'in_preparation', 'prepared', 'filed_outside', 'filed_confirmed',
    'not_applicable')),
  owner_user_id INTEGER,
  prepared_by_id INTEGER,
  prepared_by TEXT,
  prepared_at TIMESTAMPTZ,
  filed_reference TEXT,
  filed_on TEXT CHECK (filed_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  filed_recorded_by_id INTEGER,
  filed_recorded_by TEXT,
  confirmed_by_integration TEXT,           -- the connector's code; only a connector ever sets it
  confirmed_at TIMESTAMPTZ,
  notes TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (book_id, kind, period_key),
  CONSTRAINT ga_compliance_items_confirmed_by_integration CHECK (status <> 'filed_confirmed' OR confirmed_by_integration IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_compliance_items_rule_id ON ga_compliance_items (rule_id);
CREATE INDEX IF NOT EXISTS idx_ga_compliance_items_due ON ga_compliance_items (book_id, due_on);

CREATE TABLE IF NOT EXISTS ga_tds_challans (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  period_key TEXT NOT NULL,
  challan_no TEXT NOT NULL CHECK (btrim(challan_no) <> ''),
  bsr_code TEXT,
  paid_on TEXT NOT NULL CHECK (paid_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  amount NUMERIC(18,2) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'::numeric),
  section_codes TEXT[] NOT NULL DEFAULT '{}',
  notes TEXT,
  recorded_by_id INTEGER,
  recorded_by TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_tds_challans_book_id ON ga_tds_challans (book_id, period_key);

-- ─── §6.2 Banking ─────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_bank_accounts (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  ledger_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('bank', 'cash', 'card', 'wallet')),
  bank_name TEXT,
  branch TEXT,
  account_last4 TEXT CHECK (account_last4 ~ '^[0-9]{4}$'),   -- never the whole number
  ifsc TEXT,
  holder TEXT,                               -- person-held cash: whose float it is
  active BOOLEAN NOT NULL DEFAULT true,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (ledger_id),
  CONSTRAINT ga_bank_accounts_ledger_book_fk FOREIGN KEY (ledger_id, book_id) REFERENCES ga_ledgers (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_bank_accounts_book_id ON ga_bank_accounts (book_id);

CREATE TABLE IF NOT EXISTS ga_bank_statements (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  bank_account_id INTEGER NOT NULL REFERENCES ga_bank_accounts(id),
  file_name TEXT,
  file_sha256 TEXT CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  period_from TEXT CHECK (period_from ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  period_to TEXT CHECK (period_to ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  opening_balance NUMERIC(18,2) CHECK (opening_balance <> 'NaN'::numeric),
  closing_balance NUMERIC(18,2) CHECK (closing_balance <> 'NaN'::numeric),
  line_count INTEGER NOT NULL DEFAULT 0 CHECK (line_count >= 0),
  status TEXT NOT NULL DEFAULT 'imported' CHECK (status IN ('imported', 'reconciled', 'discarded')),
  source TEXT NOT NULL DEFAULT 'upload' CHECK (source IN ('upload', 'feed')),
  imported_by_id INTEGER,
  imported_by TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_bank_statements_book_id ON ga_bank_statements (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_bank_statements_bank_account_id ON ga_bank_statements (bank_account_id);

CREATE TABLE IF NOT EXISTS ga_bank_lines (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  statement_id INTEGER NOT NULL REFERENCES ga_bank_statements(id),
  bank_account_id INTEGER NOT NULL REFERENCES ga_bank_accounts(id),
  txn_date TEXT NOT NULL CHECK (txn_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  value_date TEXT CHECK (value_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  description TEXT,
  reference TEXT,
  debit NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (debit >= 0 AND debit <> 'NaN'::numeric),
  credit NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (credit >= 0 AND credit <> 'NaN'::numeric),
  balance NUMERIC(18,2) CHECK (balance <> 'NaN'::numeric),
  fingerprint TEXT NOT NULL CHECK (btrim(fingerprint) <> ''),
  status TEXT NOT NULL DEFAULT 'unmatched' CHECK (status IN ('unmatched', 'matched', 'ignored')),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (bank_account_id, fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_bank_lines_book_id ON ga_bank_lines (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_bank_lines_statement_id ON ga_bank_lines (statement_id);

CREATE TABLE IF NOT EXISTS ga_bank_matches (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  bank_line_id INTEGER NOT NULL REFERENCES ga_bank_lines(id),
  voucher_id INTEGER NOT NULL REFERENCES ga_vouchers(id),
  line_no SMALLINT,
  amount NUMERIC(18,2) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'::numeric),
  method TEXT NOT NULL CHECK (method IN ('auto', 'manual', 'created')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'undone')),
  made_by_id INTEGER,
  made_by TEXT,
  made_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  undone_by_id INTEGER,
  undone_by TEXT,
  undone_at TIMESTAMPTZ,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_bank_matches_book_id ON ga_bank_matches (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_bank_matches_bank_line_id ON ga_bank_matches (bank_line_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_bank_matches_voucher_id ON ga_bank_matches (voucher_id);

CREATE TABLE IF NOT EXISTS ga_bank_recons (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  bank_account_id INTEGER NOT NULL REFERENCES ga_bank_accounts(id),
  as_on TEXT NOT NULL CHECK (as_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  statement_balance NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (statement_balance <> 'NaN'::numeric),
  book_balance NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (book_balance <> 'NaN'::numeric),
  uncleared_debits NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (uncleared_debits <> 'NaN'::numeric),
  uncleared_credits NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (uncleared_credits <> 'NaN'::numeric),
  difference NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (difference <> 'NaN'::numeric),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'completed')),
  completed_by_id INTEGER,
  completed_by TEXT,
  completed_at TIMESTAMPTZ,
  notes TEXT,
  snapshot JSONB,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_bank_recons_book_id ON ga_bank_recons (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_bank_recons_bank_account_id ON ga_bank_recons (bank_account_id, as_on);

-- ─── §6.2 Integrations ────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ga_posting_rules (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  source_type TEXT NOT NULL CHECK (btrim(source_type) <> ''),
  name TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT false,
  mapping JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(mapping) = 'object'),
  default_dims JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(default_dims) = 'object'),
  valuation TEXT,
  mode TEXT NOT NULL DEFAULT 'review' CHECK (mode IN ('review', 'draft', 'submit', 'post')),
  auto_limit NUMERIC(18,2) CHECK (auto_limit >= 0 AND auto_limit <> 'NaN'::numeric),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  needs_confirmation BOOLEAN NOT NULL DEFAULT false,
  notes TEXT,
  updated_by_id INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (book_id, source_type)
);

-- What became of every ERP document an integration has seen: one row per (book, source type, source id).
CREATE TABLE IF NOT EXISTS ga_source_links (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  source_type TEXT NOT NULL CHECK (btrim(source_type) <> ''),
  source_id TEXT NOT NULL CHECK (btrim(source_id) <> ''),
  fingerprint TEXT,
  voucher_id INTEGER REFERENCES ga_vouchers(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'drafted', 'posted', 'skipped', 'changed', 'deleted', 'failed')),
  message TEXT,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  posted_at TIMESTAMPTZ,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (book_id, source_type, source_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_source_links_voucher_id ON ga_source_links (voucher_id);

CREATE TABLE IF NOT EXISTS ga_integration_runs (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  kind TEXT NOT NULL CHECK (kind IN ('preview', 'run')),
  source_type TEXT,
  started_by_id INTEGER,
  started_by TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  counts JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(counts) = 'object'),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_integration_runs_book_id ON ga_integration_runs (book_id, started_at);

-- An outside connection. `settings` never holds a secret: credentials live in environment variables.
CREATE TABLE IF NOT EXISTS ga_connectors (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  code TEXT NOT NULL CHECK (code IN ('gsp', 'irp_einvoice', 'ewaybill', 'traces', 'bank_feed', 'email', 'cloud_storage', 'ai_extraction')),
  status TEXT NOT NULL DEFAULT 'not_configured' CHECK (status IN ('not_configured', 'configured', 'error')),
  settings JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(settings) = 'object'),
  last_checked_at TIMESTAMPTZ,
  notes TEXT,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (book_id, code)
);

-- ─── §6.2 Documents, comments, tasks ──────────────────────────────────────────

-- A file kept in the database (15 MB at most), and what was read from it.
CREATE TABLE IF NOT EXISTS ga_documents (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  kind TEXT NOT NULL CHECK (kind IN ('invoice', 'bill', 'receipt', 'bank_statement', 'contract', 'filing_ack', 'tally_export', 'other')),
  file_name TEXT NOT NULL CHECK (btrim(file_name) <> ''),
  mime TEXT,
  size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 0 AND 15728640),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  content BYTEA CHECK (octet_length(content) <= 15728640),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'extracted', 'reviewed', 'posted', 'rejected', 'archived')),
  extracted JSONB,
  extraction_engine TEXT,
  duplicate_of_id INTEGER REFERENCES ga_documents(id),
  voucher_id INTEGER REFERENCES ga_vouchers(id),
  notes TEXT,
  uploaded_by_id INTEGER,
  uploaded_by TEXT,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, book_id)                       -- the target of ga_links_document_book_fk
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_documents_book_id ON ga_documents (book_id, sha256);
CREATE INDEX IF NOT EXISTS idx_fk_ga_documents_duplicate_of_id ON ga_documents (duplicate_of_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_documents_voucher_id ON ga_documents (voucher_id);

-- A document attached to a record of the same book (a voucher, a bill, a reconciliation…), named by entity and id.
CREATE TABLE IF NOT EXISTS ga_links (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  document_id INTEGER NOT NULL,
  entity TEXT NOT NULL CHECK (btrim(entity) <> ''),
  entity_id INTEGER NOT NULL,
  linked_by_id INTEGER,
  linked_by TEXT,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (document_id, entity, entity_id),
  CONSTRAINT ga_links_document_book_fk FOREIGN KEY (document_id, book_id) REFERENCES ga_documents (id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_links_book_id ON ga_links (book_id);
CREATE INDEX IF NOT EXISTS idx_ga_links_entity ON ga_links (entity, entity_id);

-- Comments on any record. Append-only (ga_comment_guard, below): a comment is corrected by another.
CREATE TABLE IF NOT EXISTS ga_comments (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  entity TEXT NOT NULL CHECK (btrim(entity) <> ''),
  entity_id INTEGER NOT NULL,
  body TEXT NOT NULL CHECK (btrim(body) <> ''),
  author_id INTEGER,
  author TEXT NOT NULL,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_comments_book_id ON ga_comments (book_id);
CREATE INDEX IF NOT EXISTS idx_ga_comments_entity ON ga_comments (entity, entity_id);

CREATE TABLE IF NOT EXISTS ga_tasks (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  entity TEXT,
  entity_id INTEGER,
  title TEXT NOT NULL CHECK (btrim(title) <> ''),
  details TEXT,
  assignee_id INTEGER,
  assignee TEXT,
  due_on TEXT CHECK (due_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'cancelled')),
  closed_by_id INTEGER,
  closed_by TEXT,
  closed_at TIMESTAMPTZ,
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ga_tasks_entity_pair CHECK ((entity IS NULL) = (entity_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_tasks_book_id ON ga_tasks (book_id, status);
CREATE INDEX IF NOT EXISTS idx_ga_tasks_assignee ON ga_tasks (assignee_id, status);
CREATE INDEX IF NOT EXISTS idx_ga_tasks_entity ON ga_tasks (entity, entity_id);

-- ─── §6.2 Tally voucher and master import staging ─────────────────────────────

CREATE TABLE IF NOT EXISTS ga_import_vouchers (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  import_id INTEGER NOT NULL REFERENCES ga_imports(id),
  row_no INTEGER NOT NULL CHECK (row_no >= 1),
  source_key TEXT,                           -- Tally's GUID
  tally_type TEXT,
  voucher_type TEXT CHECK (voucher_type IN ('journal', 'receipt', 'payment', 'contra', 'sales', 'purchase', 'credit_note', 'debit_note')),
  voucher_number TEXT,
  voucher_date TEXT CHECK (voucher_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  narration TEXT,
  reference TEXT,
  party_name TEXT,
  lines JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(lines) = 'array'),
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error', 'duplicate', 'skipped', 'imported')),
  problems JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(problems) = 'array'),
  voucher_id INTEGER REFERENCES ga_vouchers(id),
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_import_vouchers_book_id ON ga_import_vouchers (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_import_vouchers_import_id ON ga_import_vouchers (import_id, row_no);
CREATE INDEX IF NOT EXISTS idx_fk_ga_import_vouchers_voucher_id ON ga_import_vouchers (voucher_id);

CREATE TABLE IF NOT EXISTS ga_import_masters (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES ga_books(id),
  import_id INTEGER NOT NULL REFERENCES ga_imports(id),
  row_no INTEGER NOT NULL CHECK (row_no >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('group', 'ledger')),
  name TEXT NOT NULL CHECK (btrim(name) <> ''),
  parent_name TEXT,
  gstin TEXT,
  pan TEXT,
  state_code TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error', 'duplicate', 'skipped', 'imported')),
  problems JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(problems) = 'array'),
  created_id INTEGER,                        -- the group or ledger it made: either table, so bare
  created_by_id INTEGER,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fk_ga_import_masters_book_id ON ga_import_masters (book_id);
CREATE INDEX IF NOT EXISTS idx_fk_ga_import_masters_import_id ON ga_import_masters (import_id, row_no);

-- ─── Hard stops of the extensions ─────────────────────────────────────────────
--
-- Each function runs with an empty search_path, so every table in it is named with its schema, as the core's do.

-- The tax rows of a posted voucher are frozen, and a row is never moved into or out of one. As ga_line_guard: the voucher a
-- row belongs to (for an UPDATE, both the one it leaves and the one it joins) is read FOR SHARE, which holds its status
-- still until this transaction ends and makes this write wait for a posting in progress, which it then sees.
create or replace function ga_voucher_tax_guard()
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
        message = format('Voucher %s is posted. Its tax rows cannot be added, changed or deleted.', parent.number),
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

-- Comments are append-only.
create or replace function ga_comment_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception using
    message = 'Comments are append-only. A comment is never edited or deleted: add another one to correct it.',
    detail = 'GA_COMMENT_APPEND_ONLY',
    errcode = 'P0001';
end;
$$;

create or replace trigger ga_voucher_tax_guard before insert or update or delete on ga_voucher_taxes
  for each row execute function ga_voucher_tax_guard();
create or replace trigger ga_comment_guard before update or delete on ga_comments
  for each row execute function ga_comment_guard();
create or replace trigger ga_no_truncate before truncate on ga_voucher_taxes
  for each statement execute function ga_no_truncate();
create or replace trigger ga_no_truncate before truncate on ga_comments
  for each statement execute function ga_no_truncate();

-- Row-level security, as the core migration: on, with no policies, and the Supabase API roles revoked where they exist
-- (a local database has neither).
alter table ga_dimensions enable row level security;
alter table ga_dimension_values enable row level security;
alter table ga_tax_rules enable row level security;
alter table ga_tax_profiles enable row level security;
alter table ga_tax_codes enable row level security;
alter table ga_voucher_taxes enable row level security;
alter table ga_bills enable row level security;
alter table ga_allocations enable row level security;
alter table ga_budgets enable row level security;
alter table ga_budget_lines enable row level security;
alter table ga_recurring enable row level security;
alter table ga_recurring_runs enable row level security;
alter table ga_compliance_items enable row level security;
alter table ga_tds_challans enable row level security;
alter table ga_bank_accounts enable row level security;
alter table ga_bank_statements enable row level security;
alter table ga_bank_lines enable row level security;
alter table ga_bank_matches enable row level security;
alter table ga_bank_recons enable row level security;
alter table ga_posting_rules enable row level security;
alter table ga_source_links enable row level security;
alter table ga_integration_runs enable row level security;
alter table ga_connectors enable row level security;
alter table ga_documents enable row level security;
alter table ga_links enable row level security;
alter table ga_comments enable row level security;
alter table ga_tasks enable row level security;
alter table ga_import_vouchers enable row level security;
alter table ga_import_masters enable row level security;
do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke all on table ga_dimensions, ga_dimension_values, ga_tax_rules, ga_tax_profiles, ga_tax_codes, ga_voucher_taxes, ga_bills,
      ga_allocations, ga_budgets, ga_budget_lines, ga_recurring, ga_recurring_runs, ga_compliance_items, ga_tds_challans,
      ga_bank_accounts, ga_bank_statements, ga_bank_lines, ga_bank_matches, ga_bank_recons, ga_posting_rules, ga_source_links,
      ga_integration_runs, ga_connectors, ga_documents, ga_links, ga_comments, ga_tasks, ga_import_vouchers, ga_import_masters from anon;
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke all on table ga_dimensions, ga_dimension_values, ga_tax_rules, ga_tax_profiles, ga_tax_codes, ga_voucher_taxes, ga_bills,
      ga_allocations, ga_budgets, ga_budget_lines, ga_recurring, ga_recurring_runs, ga_compliance_items, ga_tds_challans,
      ga_bank_accounts, ga_bank_statements, ga_bank_lines, ga_bank_matches, ga_bank_recons, ga_posting_rules, ga_source_links,
      ga_integration_runs, ga_connectors, ga_documents, ga_links, ga_comments, ga_tasks, ga_import_vouchers, ga_import_masters from authenticated;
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
    'ga_dimensions', 'ga_dimension_values', 'ga_tax_rules', 'ga_tax_profiles', 'ga_tax_codes', 'ga_voucher_taxes', 'ga_bills',
    'ga_allocations', 'ga_budgets', 'ga_budget_lines', 'ga_recurring', 'ga_recurring_runs', 'ga_compliance_items', 'ga_tds_challans',
    'ga_bank_accounts', 'ga_bank_statements', 'ga_bank_lines', 'ga_bank_matches', 'ga_bank_recons', 'ga_posting_rules', 'ga_source_links',
    'ga_integration_runs', 'ga_connectors', 'ga_documents', 'ga_links', 'ga_comments', 'ga_tasks', 'ga_import_vouchers', 'ga_import_masters'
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
