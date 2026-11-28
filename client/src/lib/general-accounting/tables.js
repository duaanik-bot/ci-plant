// The tables a General Accounting screen listens to for live refresh: useRealtimeRefresh(load, GA_TABLES). When another login
// posts, approves or changes a setting, one of these changes and the database announces it (every ga_* table carries
// the realtime triggers of the General Accounting migration). A table missing here is a screen that goes stale without a sound, so
// server/src/ga-wiring.test.js holds this list to the tables the migration creates.
//
// Pure ESM, no React, no DOM, no imports.

export const GA_TABLES = Object.freeze([
  'ga_books', 'ga_years', 'ga_periods', 'ga_groups', 'ga_ledgers',
  'ga_vouchers', 'ga_voucher_lines',
  'ga_access', 'ga_approval_rules', 'ga_audit_log',
  'ga_imports', 'ga_import_ledgers', 'ga_import_bills',
]);

// The tables of the Foundation's migration (20261120130000_ga_extensions.sql, design 2026-11-20 §6.2), exactly: a slice's screen
// listens to the ones it shows, useRealtimeRefresh(load, [...GA_TABLES, ...GA_EXT_TABLES]) or a list of its own taken from here.
// A table a slice adds in its own migration is added here at integration (design §9). ga-wiring.test.js holds this list to the
// migration too.
export const GA_EXT_TABLES = Object.freeze([
  'ga_dimensions', 'ga_dimension_values',
  'ga_tax_rules', 'ga_tax_profiles', 'ga_tax_codes', 'ga_voucher_taxes',
  'ga_bills', 'ga_allocations',
  'ga_budgets', 'ga_budget_lines', 'ga_recurring', 'ga_recurring_runs',
  'ga_compliance_items', 'ga_tds_challans',
  'ga_bank_accounts', 'ga_bank_statements', 'ga_bank_lines', 'ga_bank_matches', 'ga_bank_recons',
  'ga_posting_rules', 'ga_source_links', 'ga_integration_runs', 'ga_connectors',
  'ga_documents', 'ga_links', 'ga_comments', 'ga_tasks',
  'ga_import_vouchers', 'ga_import_masters',
]);

// The tables the slices' own migrations create (design 2026-11-20 §9: a slice adds its tables in a migration of its own, and integration
// lists them here), in the order db.js replays those migrations. Every one carries the realtime triggers of its migration, but the one of
// GA_UNANNOUNCED_TABLES below. ga-wiring.test.js holds this list to what the slice migrations create, so a slice table cannot land without a
// screen being able to hear it.
export const GA_SLICE_TABLES = Object.freeze([
  // 20261120131000_ga_planning.sql (S1 planning)
  'ga_auto_reversals',
  // 20261120132000_ga_arap.sql (S2 receivables and payables)
  'ga_tds_certificates', 'ga_arap_forms', 'ga_arap_settings', 'ga_arap_party_terms',
  // 20261120133000_ga_compliance.sql (S3 compliance)
  'ga_hsn_codes', 'ga_gstr2b_imports', 'ga_gstr2b_lines', 'ga_ims_actions', 'ga_tds_challan_links', 'ga_26as_imports', 'ga_26as_lines',
  // 20261120134000_ga_integrations.sql (S4 integrations)
  'ga_posting_rule_versions', 'ga_integration_run_items',
  // 20261120135000_ga_banking.sql (S5 banking)
  'ga_bank_clearances', 'ga_cheque_books', 'ga_deposit_slips', 'ga_cheques', 'ga_bank_beneficiaries', 'ga_payment_batches',
  'ga_payment_batch_items', 'ga_cash_counts',
  // 20261120136000_ga_reports.sql (S6 reports)
  'ga_saved_views', 'ga_report_mappings', 'ga_closing_stock',
  // 20261120137000_ga_collab.sql (S7a collaboration) makes no table of its own: its records are the Foundation's.
  // 20261120138000_ga_intake.sql (S7b inbox and migration)
  'ga_import_maps',
  // 20261120139000_ga_core.sql (S8 core)
  'ga_number_series', 'ga_consolidation_adjustments', 'ga_consolidation_adjustment_lines',
  // 20261120139500_ga_assets.sql (S10 fixed assets)
  'ga_asset_categories', 'ga_assets', 'ga_asset_transfers', 'ga_dep_runs', 'ga_dep_run_lines', 'ga_asset_disposals', 'ga_asset_it_openings',
  // 20261121120000_ga_gst_link.sql (the GST portal link, design 2026-11-21)
  'ga_gst_requests', 'ga_gst_logins', 'ga_einvoices', 'ga_ewaybills',
  // 20261121130000_ga_hsn_directory.sql (GSTN's HSN/SAC list, design 2026-11-21 §D): the list every book shares, and every file of it read
  'ga_hsn_directory', 'ga_hsn_directory_loads',
  // 20261123120000_ga_trade.sql (GA's own invoicing, design 2026-11-21 own invoicing): party addresses, item settings, sales orders, and
  // the rows of every receivables/payables form
  'ga_party_addresses', 'ga_item_defaults', 'ga_item_overrides', 'ga_item_ledger_rules', 'ga_sales_orders', 'ga_sales_order_lines',
  'ga_arap_lines', 'ga_arap_details', 'ga_arap_detail_updates',
  // 20261127120000_ga_tally_items.sql (Tally's items, invoice lines and Sales Orders through the import, design 2026-11-27): the staged
  // items and orders
  'ga_import_items', 'ga_import_orders',
]);

// The one General Accounting table that carries no realtime triggers, on purpose: GSTN's HSN/SAC list. Applying a file writes some 22,000
// rows of it in one transaction; ga_hsn_directory_loads, which every check, apply and set-aside changes, carries them and is what announces a
// new list (lib/general-accounting/hsn.js GA_HSN_TABLES). Listening to this one hears nothing, and a response read from it is never answered
// from the browser's cache (the heartbeat names only the tables that announce).
export const GA_UNANNOUNCED_TABLES = Object.freeze(['ga_hsn_directory']);

// Every General Accounting table, once: the core's, the Foundation's and the slices'. What a screen that shows the whole book listens to.
export const GA_ALL_TABLES = Object.freeze([...GA_TABLES, ...GA_EXT_TABLES, ...GA_SLICE_TABLES]);
