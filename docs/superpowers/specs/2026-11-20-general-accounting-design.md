# General Accounting — complete module — Design and build plan

Date: 2026-11-20. Status: building (Anik asked to build on 2026-11-20; nothing ships: no commit, no push, no deploy,
no migration on any remote database). Worktree: `~/.config/superpowers/worktrees/ci-erp/general-accounting`, branch
`feat/general-accounting` (no upstream).

## 1. Intent (Anik's words, condensed)

One place to control the company's accounting data, automate routine entries and analysis, and work online with
departments and stakeholders. Tally holds some of the accounts today and does not give the integration, collaboration,
automation and data control needed (its subscription plans limit it). General Accounting (GA) must be a real module in
CI ERP, not a mockup, with the core workflows usable end to end, India first, other jurisdictions possible later.

## 2. Goals, non-goals, anti-goals

Goals: the workflows of §8 working end to end on the local preview with synthetic data; every legal/tax rule versioned,
sourced, reviewed; every change audited; ERP documents post once and only once; everything exportable.

Non-goals (this build): live government, bank, e-mail, cloud-storage or AI connections (adapters exist, each labelled
"Not connected" with what it needs); payroll computation (HR owns it; GA only posts its results); inventory costing
beyond the configurable valuation basis of §8.4.

Anti-goals (a failure even if it works): a duplicate posting of an ERP document; a posted entry edited in place; a filing
shown as "filed" without an integration's confirmation; a tax rate or due date hard-coded without its source; real
customer/vendor/employee/financial records in fixtures, demo data or screenshots; Finance (`/finance`, `fin_*`) or the ERP
Accounts page (`/accounts`) changed or broken.

## 3. Constraints

- Project rules (CLAUDE.md): no `git commit`, no `git push`, no deploy, no `supabase db push`, no migration applied to a
  remote database. Local embedded Postgres only (`server/ga-dev.mjs`, the test harness).
- Stack and conventions of the existing GA engine (cloned from Finance, see `docs/superpowers/specs/2026-10-16-finance-ledger-core-design.md`):
  Express routers, `tx((qc, oc) => …)` (qc = rows, oc = one row), `gaRequire(req, cap, bookId)` BEFORE `tx()`, every handler
  ends `catch (e) { next(gaMapDbError(e)); }`, routes written `r.<verb>('/general-accounting/…'` at column 0, money as
  integer paise in JS (`gaToPaise`/`gaFromPaise`, money.js) and NUMERIC(18,2) in the database, dates `YYYY-MM-DD` TEXT.
- React 18 + Tailwind + `client/src/components/ui.jsx` (Button, Field, Input, Select, SearchableSelect, Modal,
  ConfirmDialog, DataTable, Tabs, SubTabs, GroupedTabs, KpiCard, KpiRow, PageHeader, ExportMenu, StatusBadge, SearchInput,
  useToast) and the GA components (ReportParts.jsx, LedgerPicker.jsx, useReport.js, money.js). The look is CI ERP's own
  (Anik's Pureflix-derived luminous design, already in ui.jsx): reuse it, invent no new visual language.
- No new npm dependencies. Available: exceljs (server + client), pdfjs-dist (server + client), tesseract.js (client, local
  OCR), pdf-lib, multer.
- Synthetic data only. No data leaves the machine.

## 4. Approaches considered

| Approach | Trade-off | Verdict |
|---|---|---|
| A. Extend the GA clone of the Finance ledger core | Double-entry engine, approvals, month locks, append-only audit, Tally opening import and 5,000+ tests already exist and fit CI ERP's login, roles and look. Everything new posts through one engine. | **Chosen** |
| B. Adopt an open-source accounting product (ERPNext/Frappe, Odoo Community, Akaunting, LedgerSMB) | Feature-rich, but a second stack (Python/PHP), a second login and permission model, a second database, licence obligations (GPL/AGPL), and integration with CI ERP only over APIs: against "one place" and "control of data". | Rejected |
| C. Build a fresh accounting module | Repeats what A already has and verified. | Rejected |

## 5. Architecture

- **One engine.** Every entry, whatever its origin (typed, ERP posting rule, recurring, document inbox, Tally import, bank
  statement), becomes a `ga_vouchers` row with `ga_voucher_lines`, created as a draft and posted only through
  `gaSubmitVoucher` / `gaApproveVoucher` / `gaPostLocked`, so balance checks, month locks, approval rules, number minting
  and the audit log apply to all of it.
- **Legal entity = book.** CI (Colour Impressions) and DP (Darbi Print Pack) are separate books (`ga_books`), each with its
  own tax profile.
- **Dimensions** (department, branch, project, site, product line, cost centre, custom) are configured per book and tagged
  on voucher lines (`dims` JSONB: dimension id → value id).
- **Bill-wise sub-ledger.** A posted voucher that raises a receivable or payable creates `ga_bills`; receipts, payments and
  notes settle them through `ga_allocations` (Auto oldest-first or Pick, never a hard block; extra money stays on account).
- **Tax.** GST/TDS/TCS details sit on `ga_voucher_taxes` rows next to the ledger lines that carry the amounts. Rates,
  thresholds, due dates and applicability come from `ga_tax_rules`: versioned, sourced, reviewed. A pure calculator
  (`ga-tax.js`) does the arithmetic; jurisdiction-specific logic lives in `ga-tax-in.js` (India). Another jurisdiction adds
  its own module and rule rows.
- **Adapters.** ERP sources (`server/src/ga-sources/*.js`) and outside connectors (`ga_connectors`) sit behind small
  interfaces. A connector without credentials is "Not connected" and offers a local file workflow instead.
- **Idempotency.** An ERP document maps to at most one live voucher (`ga_vouchers_one_live_source`), tracked in
  `ga_source_links` with a fingerprint, so a retry or a second run finds the work done, and a later edit or delete of the
  source is reported, never silently re-posted.
- **Audit.** `ga_audit_log` (append-only, trigger-guarded) gains a `source` column; every create/edit/approve/post/
  reverse/import/export/permission change/rule review/allocation/match/automation run writes a row with actor, time,
  source and reason.

## 6. Data model — migration `20261120130000_ga_extensions.sql` (Foundation)

All new tables: `INTEGER GENERATED ALWAYS AS IDENTITY` ids, `book_id INTEGER NOT NULL REFERENCES ga_books(id)` unless
stated, money `NUMERIC(18,2)` with `<> 'NaN'` checks, dates TEXT with the `^[0-9]{4}-[0-9]{2}-[0-9]{2}$` CHECK,
`*_by_id INTEGER` (users.id, bare, no FK) + `*_by TEXT` names, `created_at TIMESTAMPTZ DEFAULT now()`. Idempotent DDL
(`IF NOT EXISTS`, `DROP CONSTRAINT IF EXISTS` then `ADD`). RLS enabled + anon/authenticated revoked, and the guarded
realtime-ping block, for every new table (copy the pattern at the end of the core migration). Index every FK.

### 6.1 Changes to existing tables
- `ga_access`: roles CHECK widened to `viewer, accountant, approver, admin, owner, finance_staff, department_head, auditor,
  advisor`; `scope JSONB NOT NULL DEFAULT '{}'` (`{"dimension_values":[ids]}` limits a grant to lines tagged with those
  values); `expires_on TEXT NULL` (date; an expired grant is no grant); `title TEXT NULL` (e.g. "External CA").
- `ga_audit_log`: `source TEXT NOT NULL DEFAULT 'ui' CHECK (source IN ('ui','automation','import','integration','system','api'))`.
- `ga_ledgers`: `gstin TEXT`, `pan TEXT`, `state_code TEXT` (2 digits), `tds_rule_key TEXT`, `credit_days INTEGER`,
  `credit_limit NUMERIC(18,2)`, `tags TEXT[] NOT NULL DEFAULT '{}'`, `default_dims JSONB NOT NULL DEFAULT '{}'`,
  `report_line TEXT`, `cash_flow_class TEXT CHECK (IN ('operating','investing','financing'))`, `tax_role TEXT CHECK (IN
  ('output_cgst','output_sgst','output_igst','output_cess','input_cgst','input_sgst','input_igst','input_cess',
  'rcm_payable','tds_payable','tds_receivable','tcs_payable','tcs_receivable'))`; `party_type` CHECK widened to
  `customer, vendor, employee` (employee sub-ledgers; `party_id` = hr person id, bare).
- `ga_voucher_lines`: `dims JSONB NOT NULL DEFAULT '{}'` with `jsonb_typeof(dims) = 'object'`; GIN index on `dims`.
- `ga_vouchers`: `source_key TEXT` (text keys such as a Tally GUID), unique partial index
  `(book_id, source_type, source_key) WHERE source_key IS NOT NULL AND status IN ('submitted','posted') AND reversed_by_id
  IS NULL AND reversal_of_id IS NULL`; `allocation_plan JSONB` (`{"mode":"auto"}` or `{"mode":"pick","bills":[{"bill_id",
  "amount"}]}`); `replaces_voucher_id INTEGER REFERENCES ga_vouchers(id)` (reverse-and-re-enter trail); `party_ledger_id
  INTEGER` (the main party, for lists; bare).
- `ga_imports.purpose` CHECK widened: `opening, parallel_tb, masters, vouchers`.

### 6.2 New tables
| Table | Columns (beyond id/book_id/created_*) |
|---|---|
| `ga_dimensions` | code (`^[A-Z0-9_]{1,20}$`), name, kind CHECK (department, branch, project, site, product_line, cost_centre, custom), required_on TEXT[] (group natures: income/expense/asset/liability), active, sort SMALLINT; UNIQUE(book_id, code) |
| `ga_dimension_values` | dimension_id FK, code, name, parent_id FK self NULL, owner_user_id NULL, active, notes; UNIQUE(dimension_id, code) |
| `ga_voucher_taxes` | voucher_id + book_id (composite FK to ga_vouchers(id, book_id)), line_no SMALLINT NULL, tax_kind CHECK (gst, tds, tcs), direction CHECK (outward, inward, payable, receivable), rule_id FK ga_tax_rules NULL, rule_key TEXT, section_code TEXT, hsn_sac TEXT, description TEXT, taxable_value, rate NUMERIC(7,4), cgst, sgst, igst, cess, withheld (all money, default 0), place_of_supply TEXT (state code), supply_type CHECK (b2b, b2c, export, sez, nil, exempt, non_gst, import, rcm) NULL, party_gstin, party_pan, deductee_kind CHECK (individual_huf, company, firm, other) NULL, reverse_charge BOOLEAN DEFAULT false, itc_eligibility CHECK (eligible, ineligible, blocked, not_applicable) DEFAULT 'not_applicable'. Guard trigger: no insert/update/delete once the voucher is posted (as `ga_line_guard`). |
| `ga_bills` | ledger_id (composite FK to ga_ledgers(id, book_id)), side CHECK (receivable, payable), bill_ref NOT NULL, bill_date, due_date, amount > 0, voucher_id (raising voucher), line_no, kind CHECK (invoice, bill, opening, debit_note, credit_note, advance, other), status CHECK (open, settled, cancelled) DEFAULT open, cancelled_by_voucher_id NULL; partial UNIQUE(book_id, ledger_id, side, lower(bill_ref)) WHERE status <> 'cancelled' |
| `ga_allocations` | bill_id FK, voucher_id (settling voucher), amount > 0, method CHECK (auto, pick, import, system), status CHECK (active, undone) DEFAULT active, made_by_id/made_by/made_at, undone_by_id/undone_by/undone_at, undo_reason |
| `ga_budgets` | year_id FK ga_years, name, status CHECK (draft, submitted, approved, archived) DEFAULT draft, version INT DEFAULT 1, notes, approved_by_id/approved_by/approved_at |
| `ga_budget_lines` | budget_id FK, ledger_id NULL, group_id NULL (one of the two), dims JSONB DEFAULT '{}', month_no SMALLINT 1..12 (1 = April), amount |
| `ga_recurring` | name, voucher_type CHECK (journal, receipt, payment, contra), template JSONB (narration, reference, lines with dims), frequency CHECK (monthly, quarterly, yearly), day_of_month SMALLINT 1..31 (31 = last day), start_on, end_on NULL, next_run_on, run_mode CHECK (draft, submit) DEFAULT draft, active |
| `ga_recurring_runs` | recurring_id FK, run_on, voucher_id NULL, status CHECK (created, failed, skipped), message; UNIQUE(recurring_id, run_on) |
| `ga_tax_profiles` | book_id PRIMARY KEY, jurisdiction DEFAULT 'IN', legal_name, gstin, pan, tan, state_code, gst_filing CHECK (monthly, qrmp, unknown) DEFAULT unknown, einvoice CHECK (required, not_required, unknown) DEFAULT unknown, tds_deductor CHECK (yes, no, unknown) DEFAULT unknown, tcs_collector CHECK (yes, no, unknown) DEFAULT unknown, aato_band TEXT, notes, updated_by_id/updated_by/updated_at |
| `ga_tax_rules` | jurisdiction DEFAULT 'IN', area CHECK (gst_rate, gst_supply, gst_return, einvoice, ewaybill, itc, tds_rate, tds_return, tds_deposit, tcs_rate, calendar, other), rule_key, version INT, title, params JSONB, applicability TEXT NOT NULL, effective_from NOT NULL, effective_to NULL, source_title, source_url, source_kind CHECK (official, secondary), last_verified_on, verified_by, confidence CHECK (verified, needs_professional_confirmation), status CHECK (proposed, active, rejected, retired) DEFAULT proposed, proposed_by_id/proposed_by/proposed_at, change_reason, reviewed_by_id/reviewed_by/reviewed_at, review_note, supersedes_id FK self NULL; UNIQUE(book_id, rule_key, version). CHECK: status active ⇒ reviewed_by_id IS NOT NULL. |
| `ga_tax_codes` | code, kind CHECK (gst, tds, tcs), label, rule_key, default_ledgers JSONB (tax_role → ledger id), active; UNIQUE(book_id, code) |
| `ga_compliance_items` | rule_key, rule_id NULL, kind (e.g. 'GSTR-1'), period_key, title, due_on, status CHECK (upcoming, in_preparation, prepared, filed_outside, filed_confirmed, not_applicable) DEFAULT upcoming, owner_user_id NULL, prepared_by_id/prepared_by/prepared_at, filed_reference, filed_on, filed_recorded_by_id/filed_recorded_by, confirmed_by_integration NULL, confirmed_at NULL, notes; UNIQUE(book_id, kind, period_key); CHECK status filed_confirmed ⇒ confirmed_by_integration IS NOT NULL |
| `ga_tds_challans` | period_key, challan_no, bsr_code, paid_on, amount, section_codes TEXT[], notes, recorded_by_id/recorded_by |
| `ga_bank_accounts` | ledger_id (composite FK), kind CHECK (bank, cash, card, wallet), bank_name, branch, account_last4 CHECK (`^[0-9]{4}$`) NULL, ifsc NULL, holder NULL (person-held cash), active; UNIQUE(ledger_id) |
| `ga_bank_statements` | bank_account_id FK, file_name, file_sha256, period_from, period_to, opening_balance NULL, closing_balance NULL, line_count, status CHECK (imported, reconciled, discarded) DEFAULT imported, source CHECK (upload, feed) DEFAULT upload, imported_by_id/imported_by |
| `ga_bank_lines` | statement_id FK, bank_account_id FK, txn_date, value_date NULL, description, reference NULL, debit DEFAULT 0, credit DEFAULT 0, balance NULL, fingerprint NOT NULL, status CHECK (unmatched, matched, ignored) DEFAULT unmatched; UNIQUE(bank_account_id, fingerprint) |
| `ga_bank_matches` | bank_line_id FK, voucher_id, line_no, amount, method CHECK (auto, manual, created), status CHECK (active, undone) DEFAULT active, made_by_id/made_by/made_at, undone_by_id/undone_by/undone_at |
| `ga_bank_recons` | bank_account_id FK, as_on, statement_balance, book_balance, uncleared_debits, uncleared_credits, difference, status CHECK (draft, completed) DEFAULT draft, completed_by_id/completed_by/completed_at, notes, snapshot JSONB |
| `ga_posting_rules` | source_type, name, enabled DEFAULT false, mapping JSONB DEFAULT '{}', default_dims JSONB DEFAULT '{}', valuation TEXT NULL, mode CHECK (review, draft, submit, post) DEFAULT review, auto_limit NULL, version INT DEFAULT 1, needs_confirmation BOOLEAN DEFAULT false, notes, updated_by_id/updated_by/updated_at; UNIQUE(book_id, source_type) |
| `ga_source_links` | source_type, source_id TEXT, fingerprint, voucher_id NULL, status CHECK (pending, drafted, posted, skipped, changed, deleted, failed), message, first_seen_at, last_seen_at, posted_at; UNIQUE(book_id, source_type, source_id) |
| `ga_integration_runs` | kind CHECK (preview, run), source_type NULL, started_by_id/started_by, started_at, finished_at, counts JSONB, status CHECK (running, done, failed) |
| `ga_connectors` | code CHECK (gsp, irp_einvoice, ewaybill, traces, bank_feed, email, cloud_storage, ai_extraction), status CHECK (not_configured, configured, error) DEFAULT not_configured, settings JSONB (never a secret), last_checked_at, notes; UNIQUE(book_id, code) |
| `ga_documents` | kind CHECK (invoice, bill, receipt, bank_statement, contract, filing_ack, tally_export, other), file_name, mime, size_bytes, sha256, content BYTEA (≤ 15 MB), status CHECK (new, extracted, reviewed, posted, rejected, archived) DEFAULT new, extracted JSONB, extraction_engine TEXT, duplicate_of_id FK self NULL, voucher_id NULL, notes, uploaded_by_id/uploaded_by/uploaded_at |
| `ga_links` | document_id FK, entity TEXT, entity_id INTEGER, linked_by_id/linked_by/linked_at; UNIQUE(document_id, entity, entity_id) |
| `ga_comments` | entity, entity_id, body NOT NULL, author_id, author; append-only (guard trigger refuses update/delete) |
| `ga_tasks` | entity NULL, entity_id NULL, title, details, assignee_id, assignee, due_on NULL, status CHECK (open, done, cancelled) DEFAULT open, closed_by_id/closed_by/closed_at |
| `ga_import_vouchers` | import_id FK, row_no, source_key, tally_type, voucher_type, voucher_number, voucher_date, narration, reference, party_name, lines JSONB, status CHECK (ok, error, duplicate, skipped, imported) DEFAULT ok, problems JSONB DEFAULT '[]', voucher_id NULL |
| `ga_import_masters` | import_id FK, row_no, kind CHECK (group, ledger), name, parent_name, gstin, pan, state_code, details JSONB, status CHECK (ok, error, duplicate, skipped, imported) DEFAULT ok, problems JSONB DEFAULT '[]', created_id NULL |

`client/src/lib/general-accounting/tables.js` gains `GA_EXT_TABLES` = exactly the tables this migration creates (a test pins it).

Slice migrations, registered in `db.js` init() in this order after `ga_extensions`, each owned by one slice and starting as
`SELECT 1;`: `20261120131000_ga_planning.sql`, `…132000_ga_arap.sql`, `…133000_ga_compliance.sql`,
`…134000_ga_integrations.sql`, `…135000_ga_banking.sql`, `…136000_ga_reports.sql`, `…137000_ga_collab.sql`,
`…138000_ga_intake.sql`. Every statement idempotent.

## 7. Roles and capabilities (`client/src/lib/general-accounting/caps.js`, the ONE table)

| Capability | viewer | accountant | approver | admin | owner | finance_staff | department_head | auditor | advisor |
|---|---|---|---|---|---|---|---|---|---|
| view | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ (scoped) | ✓ | ✓ |
| enter (drafts, bills, receipts, payments) | | ✓ | ✓ | | ✓ | ✓ | | | |
| ledger (chart of accounts, dimensions) | | ✓ | | ✓ | ✓ | | | | |
| import (Tally, spreadsheets, statements) | | ✓ | | ✓ | ✓ | | | | |
| approve | | | ✓ | | ✓ | | | | |
| admin (access, approval rules, months, automation policy) | | | | ✓ | ✓ | | | | |
| reconcile (bank matching, reconciliation) | | ✓ | | | ✓ | ✓ | | | |
| compliance (calendar, returns data, record filed) | | ✓ | | | ✓ | | | | ✓ |
| rule_propose | | ✓ | | ✓ | ✓ | | | | ✓ |
| rule_review (maker ≠ checker) | | ✓ | | ✓ | ✓ | | | | |
| budget | | ✓ | | ✓ | ✓ | | ✓ (scoped) | | |
| collaborate (comment, upload, download) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| assign (tasks) | | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | |
| integrate (posting rules, runs) | | ✓ | | ✓ | ✓ | | | | |
| audit (activity log, audit pack) | | ✓ | ✓ | ✓ | ✓ | | | ✓ | |

`export` stays the grant's `can_export` flag. `gaRequire(req, cap, bookId, { scoped = 'refuse' })`: a grant with a non-empty
`scope` is refused unless the route passes `{ scoped: 'allow' }`, and such routes filter to the scope (overview, budgets vs
actuals, vouchers list/view, my work, comments/tasks/documents on visible records). Expired grants are ignored.

## 8. Workflows (slices)

### 8.0 Foundation (F) — before every slice
1. The migration of §6, `db.js` registration (core → extensions → slice stubs), the slice stub files.
2. caps.js (§7), `ga-access.js` (expiry, scope, `{ scoped }`), `ga-audit.js` (`source` param, default 'ui').
3. Line dims: `gaCleanLines` accepts `dims` (object of dimension id → value id); `gaCheckDims(qc, bookId, lines)` refuses an
   unknown/inactive/other-book dimension or value; missing required dims are a warning returned to the caller, never a
   refusal (Anik: no hard blockers). `gaInsertLines`, `gaLinesOf`, `gaSnapshot`, voucher view and the voucher list carry
   dims; the vouchers list accepts `dim=<dimId>:<valueId>`.
4. `server/src/ga-tax.js` (pure: paise arithmetic, GST split intra/inter-state by state code, round half up to paise, TDS
   amount from a rule's params, `gaActiveRule(rules, rule_key, date)`), `ga-tax-in.js` (India: state codes, GSTIN shape
   and check digit, PAN from GSTIN, deductee kind from the PAN's 4th letter), and DB helper
   `gaActiveRules(qc, bookId, { area, date })` (status = 'active' only).
5. `gaCreateTaxedDraft(qc, oc, spec, actor, { source = 'ui' })` in `ga-vouchers.js`: the ONE builder every slice uses for
   app-made drafts of any type (sales, purchase, credit_note, debit_note, receipt, payment, journal, contra). Spec:
   `{ book_id, voucher_type, voucher_date, narration, reference, lines:[{ledger_id, debit_paise, credit_paise, narration,
   bill_ref, bill_date, due_date, dims}], taxes:[…ga_voucher_taxes fields in paise…], party_ledger_id, allocation_plan,
   source_type, source_id, source_key, source_fingerprint, client_key, document_ids }`. Balanced or refused; ledgers and
   dims checked; idempotent (client_key, or an existing draft/live voucher for the same source → returned as is with
   `existing: true`); links documents via `ga_links`; audits `create` with the source.
6. Post hooks: `server/src/ga-post-hooks.js` exports `gaAfterPost(qc, oc, voucher, lines, actor)` and
   `gaAfterReverse(qc, oc, originalId, reversal, actor)` (no-ops in F; AR/AP fills them); `gaPostLocked` calls them in the
   same transaction after posting (reversal → `gaAfterReverse`).
7. Reverse and re-enter: `POST /general-accounting/vouchers/:id/reverse-replace` (reason required) reverses (through the
   normal reversal rule) and creates a draft copy with `replaces_voucher_id`, taxes and dims copied. VoucherDetail shows
   the button and the trail both ways.
8. Routers: `routes/ga-planning.js`, `ga-arap.js`, `ga-compliance.js`, `ga-integrations.js`, `ga-banking.js`,
   `ga-reports-ext.js`, `ga-collab.js`, `ga-intake.js`, each a stub `Router` mounted in `app.js` after the GA router; a
   25 MB JSON limit for `^/api/general-accounting/(documents|intake|bank-statements|migration)` paths.
9. Client shell: an in-module navigation bar (`components/general-accounting/GaNav.jsx`) on every GA page — Overview ·
   Vouchers · Receivables · Payables · Banking · Reports · Compliance · Planning · Inbox · Integrations · Migration ·
   My work · Setup — and routes in `GeneralAccounting.jsx` to page stubs: `Overview.jsx` (index), `Vouchers.jsx`
   (moves to `vouchers`), `Receivables.jsx`, `Payables.jsx`, `Banking.jsx`, `Compliance.jsx`, `Planning.jsx`, `Inbox.jsx`,
   `Integrations.jsx`, `Migration.jsx`, `MyWork.jsx`, `DataExport.jsx` (under Setup), existing `Reports.jsx`, `Setup.jsx`,
   `VoucherPrint.jsx`. Sidebar group "General Accounting": GA Overview, GA Vouchers, GA Reports, GA Setup. Each page stub
   says what it will hold. `components/general-accounting/RecordPanel.jsx` stub (comments · tasks · documents · history for
   any record; Collaboration fills it), rendered in VoucherDetail.
10. `server/ga-dev.mjs`: demo logins for every stakeholder role (invented `@ga.dev` emails): md (owner+approver+admin),
    acct (accountant), staff (finance_staff), depthead (department_head, scoped after Planning seeds a department),
    auditor (auditor), ca (advisor, title "External CA"). The harness (`ga-pg-harness.js`) gains the same roles for tests.
11. Tests: pure (ga-tax, ga-tax-in, caps), pg (the migration's tables/guards, scoped/expired access, gaCreateTaxedDraft,
    dims, reverse-replace), and every existing GA test still green (update pins that the new shell changes).

### 8.1 Planning: dimensions, ledgers, budgets, recurring (S1)
Owns: `routes/ga-planning.js`, `ga-planning.js`, `ga-masters.js` (ledger fields of §6.1), `components/general-accounting/
LedgerForm.jsx`, `ChartOfAccounts.jsx`, `VoucherForm.jsx` + `LineRow.jsx` (a dims picker per line, defaulted from the
ledger's `default_dims`), `pages/general-accounting/Planning.jsx`, `lib/general-accounting/planning.js`, migration
`…131000_ga_planning.sql`.
- Dimensions: CRUD of dimensions and values (tree), owners (dept heads), required-on natures; Setup shows them.
- Ledger master: GSTIN/PAN/state (validated with ga-tax-in), TDS rule, credit days/limit, tags, default dims, report line,
  cash-flow class, tax role; employee sub-ledgers.
- Budgets: per year, by ledger or group × dims × month; draft → submitted → approved (approver/owner); copy last year's
  actuals as a starting point; Budget vs actual report by dimension value (month, quarter, YTD, variance, %), scoped grants
  see their own values only; drill to the ledger statement filtered by dim.
- Recurring journals: templates, schedule, "Run due now" (idempotent per (recurring, run_on)), history; run_mode submit
  goes through gaSubmitVoucher (approval rules apply).

### 8.2 Receivables and payables (S2)
Owns: `routes/ga-arap.js`, `ga-arap.js`, `ga-post-hooks.js`, `pages/general-accounting/Receivables.jsx`, `Payables.jsx`,
`components/general-accounting/arap/*`, `lib/general-accounting/arap.js`, migration `…132000_ga_arap.sql`.
- Sales invoice (GST: HSN/SAC, rate from the active rule for the HSN, intra/inter-state split from the book's and party's
  state codes, place of supply, B2B/B2C), customer credit note, debit note; purchase bill (vendor bill no./date, ITC
  eligibility, reverse charge, TDS section from the rules → TDS payable line, party credited net), vendor debit note.
  All built with `gaCreateTaxedDraft`, then the normal submit/approve/post.
- Bills on posting (`gaAfterPost`): a raising line on a party ledger (debit on a receivable party, credit on a payable
  party) makes a bill (ref = bill_ref or the voucher number); settling lines apply the voucher's `allocation_plan`
  (Auto = oldest due first, then oldest date, then ref; Pick = the listed bills, trimmed to the money); leftover stays on
  account. Reversal (`gaAfterReverse`) cancels bills the original raised and undoes its allocations (money goes back on
  account). Allocations can be redone later without reversing the receipt.
- Receipts (bank/cash, customer TDS deducted → TDS receivable line) and payments (approval rules apply: payments above
  the limit need an Approver), partial payments, advances, on-account.
- Aging (receivable/payable; buckets configurable, default 0–30, 31–60, 61–90, 90+ by due date), overdue list, party
  statements (opening, bill-wise, running balance; print/PDF/Excel), credit-limit warning (never a block).
- Open invoices + on-account always equal the party ledger's balance (a test pins it).

### 8.3 Compliance: tax rules, codes, calendar, returns data (S3)
Owns: `routes/ga-compliance.js`, `ga-compliance.js`, `ga-tax-rules-seed.js`, `pages/general-accounting/Compliance.jsx`,
`components/general-accounting/compliance/*`, `lib/general-accounting/compliance.js`, migration `…133000_ga_compliance.sql`.
- Tax profile per book (GSTIN/PAN/TAN/state/filing frequency/e-invoice/TDS deductor; unknowns shown as "To confirm").
- Rules registry: list by area, version history, source link, effective window, last verified, confidence badge
  ("Verified — official source" / "Needs professional confirmation"); propose a new version (reason required) → review by
  another person with rule_review → active; reject; retire. Only active rules drive calculations. Overlapping active
  windows for one rule_key are refused.
- Seed (`gaSeedTaxRules`): the rules of §10, as status 'proposed' with their sources (real setups review them in the app;
  the local demo approves the verified ones as a recorded demo review).
- Tax codes: GST 0/5/12/18/28/exempt/nil/non-GST, TDS table items, TCS — each pointing at its rule_key and default ledgers.
- Compliance calendar: generated from active calendar rules for the book's filing profile (12 months ahead); statuses;
  "Record as filed" (ARN/acknowledgement, date, evidence document) → `filed_outside`, always shown as "Recorded by <name>
  — not confirmed by an integration"; `filed_confirmed` only by a connector (none configured). Overview shows the next
  30 days.
- Returns data (prepared, never filed): GSTR-1 (B2B, B2CL, B2CS, CDNR, HSN summary, document summary), GSTR-3B (3.1, 4),
  ITC register (eligible/ineligible/blocked, RCM), inverted-duty working (Rule 89(5) inputs, flagged for CA confirmation),
  TDS deducted by section/quarter/deductee (Form 140 data), challans, TDS receivable; Excel/JSON downloads labelled
  "Prepared by General Accounting — upload and filing are done on the government portal".
- Connectors page: GSP, IRP e-invoice, e-way bill, TRACES — "Not connected", what each needs (provider contract,
  credentials in environment variables, sandbox), and the local workflow that works without it.

### 8.4 Integrations and automation (S4)
Owns: `routes/ga-integrations.js`, `ga-integrations.js`, `server/src/ga-sources/*.js`, `pages/general-accounting/
Integrations.jsx`, `components/general-accounting/integrations/*`, `lib/general-accounting/integrations.js`, migration
`…134000_ga_integrations.sql`.
- Adapter interface: `{ type, label, module, list(ctx, {from, to}) → [{source_id, date, fingerprint, amount, party,
  summary}], build(row, rule, ctx) → spec for gaCreateTaxedDraft | { problem } }`. Book = the ERP document's billing
  entity → `ga_books.billing_entity_id`.
- Sources: Sales (`invoices` incl. direct invoices: sales + output GST + party), receipts (`payments`), Procurement
  (`purchase_bills` + lines, `vendor_payments`, GRNs valued at the PO line rate → inventory / goods-received-not-billed),
  Warehouse (`stock_movements` consumption and wastage at the batch's GRN rate or `materials.std_rate`), Production
  (`fg_receipt` movements at a configured standard: needs confirmation), Shop floor (wastage), HR & Payroll (`hr.runs`
  finalised → salary expense/payable; `hr.payment_batches` confirmed → payable/bank-or-cash by channel mapping;
  `hr.advance_txns` → staff advances). Valuation bases are configuration, flagged `needs_confirmation`.
- Posting rules per source (ledger mapping, default dims, mode review/draft/submit/post, auto limit above which a post
  becomes a submit for approval), versioned with audit.
- Preview (dry run): new / already posted / changed since posting / deleted / problems, totals. Run: creates through
  `gaCreateTaxedDraft` with `source_type/source_id/fingerprint`, then submits/posts per mode; `ga_source_links` records
  everything; a repeat run posts nothing twice; a changed/deleted source is an exception with a suggested reversal.
- Every automated action audited with `source: 'automation'` and the rule version.

### 8.5 Cash and banking (S5)
Owns: `routes/ga-banking.js`, `ga-banking.js`, `pages/general-accounting/Banking.jsx`, `components/general-accounting/
banking/*`, `lib/general-accounting/banking.js`, migration `…135000_ga_banking.sql`.
- Bank and cash accounts on Bank/Cash ledgers (person-held cash accounts such as a supervisor's float), balances.
- Cash book and bank book per account (running balance, cleared/uncleared).
- Transfers between accounts (contra draft → normal posting).
- Statement import: CSV/XLSX parsed in the browser with column mapping (date, description, reference, debit, credit,
  balance) and saved mappings per bank; fingerprints refuse duplicate lines across imports; file hash warns on a re-upload.
- Matching: suggestions (same amount, date ±3 days, reference words), confirm/undo, many-to-one; create a draft voucher
  from an unmatched line (bank charges, interest); ignore with reason.
- Reconciliation: as-on date, statement balance vs book balance, uncleared items, difference; complete (snapshot) →
  history; BRS report printable/exportable. Unreconciled items list.

### 8.6 Reports, overview, exports (S6)
Owns: `routes/ga-reports-ext.js`, `ga-reports-ext.js`, `pages/general-accounting/Overview.jsx`, `DataExport.jsx`,
`components/general-accounting/reports/*` (new report tabs registered by S6 inside `Reports.jsx`, which S6 owns from now),
`lib/general-accounting/reports-ext.js`, `scripts/ga-export.mjs`, migration `…136000_ga_reports.sql`.
- Profit and loss, balance sheet (current-year profit carried to reserves), cash flow (direct, from bank/cash movements
  classified by the counter-ledger's `cash_flow_class`, unclassified shown), general ledger (all ledgers), journal
  register, comparatives (previous period/year), by-dimension filter.
- Overview: cash and bank balances, receivables/payables (total, overdue), P&L month and year to date, pending approvals,
  drafts, unreconciled items, compliance due in 30 days, integration exceptions, budget vs actual by department. Every
  figure drills to its report → ledger → voucher → source document (ERP document link or attached file).
- Exports: CSV/XLSX for every report, print-friendly pages, an audit pack (GL with source references, vouchers with their
  approvals, audit log, rules in force) as XLSX, full book export (JSON of every ga_* row of the book) and
  `scripts/ga-export.mjs` (local backup: one CSV per table + manifest). Every export audited (`action: 'export'`).

### 8.7 Collaboration and access (S7a)
Owns: `routes/ga-collab.js`, `ga-collab.js`, `ga-admin.js` (grants: new roles, scope, expiry, title),
`components/general-accounting/RecordPanel.jsx`, `GeneralAccountingAccess.jsx` (Setup › Access),
`pages/general-accounting/MyWork.jsx`, `lib/general-accounting/collab.js`, migration `…137000_ga_collab.sql`.
- Access: grant/revoke with the nine roles, department scope, expiry, title; every change audited (exists; extend).
- RecordPanel on any record (voucher, bill, bank reconciliation, compliance item, budget, rule): comments (append-only),
  tasks (assign, due, done), documents (upload ≤ 15 MB to `ga_documents`, download, link), and history (the record's audit
  rows, approvals included).
- My work: my open tasks, approvals waiting for me, drafts I made that were rejected, compliance items I own, recent
  comments on records I touched. Notifications through the app's existing notify path (`ga_approval`, `ga_decision`
  kinds exist; add `ga_task` if the notify categories allow it — otherwise report it as a wiring request).

### 8.8 Assisted entry and migration (S7b)
Owns: `routes/ga-intake.js`, `ga-intake.js`, `ga-migration.js`, `pages/general-accounting/Inbox.jsx`, `Migration.jsx`,
`components/general-accounting/intake/*`, `lib/general-accounting/intake.js` (extraction heuristics), `lib/general-
accounting/tally-xml.js` (a dependency-free XML reader), migration `…138000_ga_intake.sql`.
- Inbox: upload invoices/bills/receipts/statements (stored in `ga_documents`), extraction in the browser (pdfjs text
  layer; tesseract.js for images/scans; "AI extraction — not connected" labelled), suggested fields (party, GSTIN,
  invoice no./date, taxable value, CGST/SGST/IGST, total, HSN) each with a confidence and its source (page + text
  snippet), duplicate detection (same file hash; same party GSTIN + invoice number; same amount + date + party), human
  review → a draft voucher through `gaCreateTaxedDraft` (never posted by the inbox), statements hand off to Banking.
- Automatic posting stays a policy of Integrations (§8.4); the inbox never posts.
- Migration: Tally XML (masters: groups, ledgers with GSTIN/PAN/state; vouchers: Day Book with bill allocations and GUIDs)
  and spreadsheets (template with date, type, number, ledger, debit, credit, narration, reference, bill ref): upload →
  parse → field/ledger/type mapping (saved) → validation (balanced, ledger known or to be created, date inside the books,
  open month) → duplicate detection (GUID; type+number+date; already imported) → dry run (counts and totals by type and
  ledger) → error report (CSV) → commit (masters via ga-masters; vouchers via gaCreateTaxedDraft with `source_type
  'tally'`/`'sheet'` and `source_key`, then posted by the committing approver; idempotent) → reconciliation of imported
  totals against the file (voucher counts by type, per-ledger Dr/Cr, differences listed). The existing opening-balance
  import stays as it is.

## 9. Ownership and wiring rules for the build
- A slice edits only the files it owns. Shared files (`app.js`, `db.js`, `App.jsx`, `AppLayout.jsx`, `GeneralAccounting.jsx`,
  `GaNav.jsx`, `caps.js`, `tables.js`, `writeOnce.js`, `ga-errors.js`, `ga-vouchers.js`, `routes/general-accounting.js`,
  both GA migrations of F) change only in F or at integration: a slice lists what it needs as a "wiring request".
- `client/src/lib/writeOnce.js` MINTING_POSTS must equal the routes that mint a number (`mint-routes-join-once.test.js`
  derives it): a slice lists its minting routes; integration adds them.
- New error sentences: use the existing GA codes with a custom message (`gaError(status, code, message)`).
- Every table a slice adds goes in its own slice migration with RLS, revokes and the realtime block, and is reported so
  integration adds it to `GA_EXT_TABLES`.
- Tests: `server/src/ga-<slice>*.test.js` (pure) and `ga-pg-<slice>*.test.js` (GA_PG=1, `gaBootPg`). Run
  `node --test src/ga-<slice>*.test.js` and `GA_PG=1 node --test --test-concurrency=1 src/ga-pg-<slice>*.test.js`.
- Synthetic data only; demo parties and people are invented and marked "(Demo)". No outside calls.

## 10. Tax and legal rules to seed (checked 2026-11-20)

Each is seeded with status `proposed`; "Verified" means the text was found on a government site, "Confirm" means it needs a
professional's confirmation before use (secondary source, or applicability that depends on the business's facts).

| rule_key | What | Effective | Source | Confidence |
|---|---|---|---|---|
| IN.GST.RATE.4819 v1 | Cartons, boxes, cases of paper/paperboard (HSN 4819 10, 4819 20): 12% | in force until 2025-09-21 (window seeded from 2025-04-01) | PIB annexure to the 56th GST Council recommendations: https://static.pib.gov.in/WriteReadData/specificdocs/documents/2025/sep/doc202594627601.pdf | Verified (notification number to confirm) |
| IN.GST.RATE.4819 v2 | Same goods: 5% | 2025-09-22 → | same + PIB factsheet https://www.pib.gov.in/FactsheetDetails.aspx?Id=149265 | Verified |
| IN.GST.RATE.4810 | Coated paperboard (HSN 4810): 18% | 2025-09-22 → | secondary (taxguru GST 2.0 article) | Confirm |
| IN.GST.SUPPLY.SPLIT | Supplier's location and place of supply in the same State/UT: intra-State (CGST + SGST); different: inter-State (IGST); place of supply of goods per s.10 (where movement ends; unregistered buyer: invoice address) | 2017-07-01 → | IGST Act s.7 https://taxinformation.cbic.gov.in/content/html/tax_repository/gst/acts/2017_IGST_Act/active/chapteriv/section7_v1.00.html ; s.8 https://taxinformation.cbic.gov.in/content/html/tax_repository/gst/acts/2017_IGST_Act/active/chapteriv/section8_v1.00.html ; s.10 https://taxinformation.cbic.gov.in/content/html/tax_repository/gst/acts/2017_IGST_Act/active/chapterv/section10_v1.00.html | Verified |
| IN.GST.RETURN.GSTR1 | GSTR-1: monthly by the 11th; QRMP quarterly by the 13th | current | GST portal; CGST Rules r.59 | Verified |
| IN.GST.RETURN.GSTR3B | GSTR-3B: monthly by the 20th; QRMP: 22nd or 24th by state (Punjab: 24th) | current | CGST Rules r.61 (CBIC tax information portal); QRMP advisory | Verified |
| IN.GST.RETURN.3B_LOCK | GSTR-3B liability auto-filled from GSTR-1/1A is not editable; correct through GSTR-1A | from the July 2025 tax period | GSTN advisory: https://www.mahagst.gov.in/public/uploads/gstnadvisory/1760596521_352%20Advisory%20regarding%20non-editable%20of%20auto-populated%20liability%20in%20GSTR-3B.pdf | Verified |
| IN.GST.ITC.IMS | Inward invoices/credit notes acted on in IMS (accept/reject/pending); credit-note ITC reduction question | from the October 2025 tax period | GSTN FAQ: https://tutorial.gst.gov.in/downloads/news/creative_faq_on_gstr9_for_24_25_dt_15_oct_25_v6_final.pdf | Verified |
| IN.GST.EINV.THRESHOLD | e-invoice (IRN) mandatory where aggregate turnover (PAN-wide) exceeded ₹5 crore in any FY since 2017-18 | 2023-08-01 → | Notif. 10/2023-CT via the e-invoice portal: https://einvoice6.gst.gov.in/content/e-invoicing-mandatory-for-business-with-aato-of-rs-5-cr/ | Verified (applicability: confirm turnover) |
| IN.GST.EINV.30DAY | AATO ≥ ₹10 crore: e-invoices cannot be reported to the IRP more than 30 days after the document date | 2025-04-01 → | GSTN advisory: https://www.mahagst.gov.in/public/uploads/gstnadvisory/1760531580_293%20Advisory%20Time%20Limit%20for%20Reporting%20e%20Invoice%20on%20the%20IRP%20Portal%20%20Lowering%20of%20Threshold%20to%20AATO%2010%20Crores%20and%20Above.pdf | Verified |
| IN.GST.EWB.THRESHOLD | e-way bill when consignment value exceeds ₹50,000 (exceptions in r.138(14)) | current | CGST Rules r.138: https://taxinformation.cbic.gov.in/content/html/tax_repository/gst/rules/cgst_rules/active/chapter16/rule138_v1.00.html | Verified |
| IN.GST.REFUND.INVERTED | Refund of unutilised ITC from an inverted duty structure (s.54(3), formula r.89(5)) | current | secondary | Confirm |
| IN.TDS.ACT2025 | TDS under Income-tax Act 2025 s.393 for credits/payments on or after 2026-04-01; 1961 Act before | 2026-04-01 → | Transition FAQ: https://www.incometaxindia.gov.in/documents/81799/11848482/FAQs-on-Interplay-and-Transition.pdf | Verified |
| IN.TDS.393.CONTRACT | Contractors (s.393(1) Table item 6(i)): 1% individual/HUF, 2% others; no TDS ≤ ₹30,000 single and ≤ ₹1,00,000 aggregate in the FY | 2026-04-01 → | https://wm.incometaxindia.gov.in/web/guest/w/tds-rates ; TDS FAQ https://www.incometaxindia.gov.in/documents/d/guest/faqs-on-tax-deducted-source | Verified |
| IN.TDS.393.PROF | Professional/technical fees (Table item 6(iii)): 10%; 2% for fees for technical services; threshold ₹50,000 in the FY | 2026-04-01 → | same | Verified |
| IN.TDS.393.RENT | Rent (Table item 2): 2% plant/machinery/equipment; 10% land/building/furniture; threshold ₹50,000 a month | 2026-04-01 → | same | Verified |
| IN.TDS.393.COMMISSION | Commission (not insurance) or brokerage, s.393(1) Table S.No. 1(ii): 2%, threshold ₹20,000 (commission paid by individuals/HUF under item 6(ii): confirm) | 2026-04-01 → | https://wm.incometaxindia.gov.in/web/guest/w/tds-rates ; Section 393 text https://www.incometaxindia.gov.in/documents/20117/42998/Section-393_2026-04-01_05-15-05_249d73_en.pdf/e3e175fc-b0b9-b1b1-b533-083cff93fcbd?version=13.0&t=1775043916602 | Verified (6(ii): confirm) |
| IN.TDS.393.GOODS | Purchase of goods: a buyer whose turnover exceeded ₹10 crore in the preceding FY deducts 0.1% of purchases from a resident seller above ₹50 lakh in the FY, at credit or payment (advances included) | 2026-04-01 → | https://wm.incometaxindia.gov.in/w/tds-on-purchase-of-goods | Verified (applicability: confirm turnover) |
| IN.TDS.APPLICABILITY | Whether an individual/HUF (both books' PANs are of individuals) must deduct depends on the previous year's turnover | — | to confirm with the CA | Confirm |
| IN.TDS.RETURN.F140 | Form 140 (was 26Q), quarterly, non-salary TDS: due 31 Jul, 31 Oct, 31 Jan, Q4 by 31 May | 2026-04-01 → | https://www.incometaxindia.gov.in/documents/d/guest/fn-140 ; FAQs on forms | Verified (Q4 date: confirm) |
| IN.TDS.DEPOSIT | TDS deposit (non-government deductor, with challan): within 7 days from the end of the month of deduction; deductions of March by 30 April (Income-tax Rules 2026 r.218, was r.30) | 2026-04-01 → | https://www.incometaxindia.gov.in/w/rule-218-1 ; transition FAQ https://www.incometaxindia.gov.in/documents/81799/11848482/FAQs-on-Interplay-and-Transition.pdf | Verified |
| IN.TCS.SCRAP | TCS on sale of scrap (paper waste) | 2026-04-01 → | not confirmed | Confirm |

Found in the live ERP (read-only, 2026-11-20), reported to Anik, not fixed here: CI-INV-0109 has one carton line at 18%,
CI-INV-0076 one line at 12%; both billing entities' default `gst_rate` is still 18.

## 11. Outside connections (adapters only; "Not connected" until configured)
GSP for GST returns and GSTR-2B/IMS pull; IRP e-invoice (IRN, signed QR); e-way bill; TRACES (TDS statements, 26AS/AIS);
bank feeds; e-mail delivery of statements; cloud storage for documents (today: database storage); AI extraction (today:
local pdfjs text + tesseract OCR). Each needs a provider contract or account, credentials in environment variables
(never in the database or source), and a sandbox before live use.

## 12. Demo data (local preview only)
Invented: customers "Northwind Remedies Pvt Ltd (Demo)", "Bluepeak Pharma LLP (Demo)", "Sunvale Foods Pvt Ltd (Demo)",
"Corala Healthcare (Demo)"; vendors "Greyleaf Boards Pvt Ltd (Demo)", "Inkwell Colours (Demo)", "Brightfoil Industries
(Demo)", "Rapid Roadways Transport (Demo)", "Meridian & Co, Chartered Accountants (Demo)"; departments Printing, Die
Cutting, Pasting, Admin, Sales; projects "Line 2 expansion (Demo)"; a demo bank "Demo Bank — Current A/c ••1234"; invented
GSTINs/PANs with valid shapes. Seeded through the app's own functions so every row is a real, audited workflow.

## 13. Verification
All server tests (`npm test -w server`), all GA pg suites (`GA_PG=1`), the client build, then a browser walk of every
workflow on the local preview (http://localhost:5941/general-accounting) with the demo logins.

## 14. Needs professional confirmation (carried to the handoff)
Every rule marked "Confirm" in §10; e-invoice applicability (turnover); filing frequency of each book; TDS deductor status
and TAN; valuation bases for inventory/production postings; the cash-flow classification of ledgers; the chart of
accounts mapping from Tally.
