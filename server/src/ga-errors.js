// How General Accounting refuses (spec §9.3): one shape for every refusal, one plain sentence for every code, and a
// translation from the database's own refusals into the same shape, so a screen reads one kind of error
// whoever made it.
//
// A refusal is  Object.assign(new Error(sentence), { status, body: { code, … } }).  The central handler
// in app.js writes  { error: sentence, ...body }  and nothing else of the error, so a structured field
// hung anywhere but `body` never reaches the screen (structured-errors.test.js guards the spelling).
//
// The database refuses some things itself: the hard-stop triggers of spec §7.2 (a pg error whose DETAIL
// is a GA_ code) and a handful of constraints (the unique indexes, three CHECKs and the foreign keys,
// named in migration 20261027104320). Those reach a route as pg errors. gaMapDbError turns each into a
// refusal; every route ends  catch (e) { next(gaMapDbError(e)); }.
//
// Every other error becomes ONE fixed 500, GA_SERVER_ERROR, whose sentence says nothing of what went
// wrong. The central handler writes err.message to the browser, and a database's own words name its
// columns, tables, constraints and users ('null value in column "group_id" of relation "ga_ledgers"…',
// 'password authentication failed for user "postgres"'). The original rides along as `cause`, which that
// handler's console.error logs.

// The plain sentence for each code. The database can say a code only in general terms. Wherever a
// screen knows more (the figures, the line, the month) the check in ga-rules.js, or the posting
// code, says it first, in ga-rules' more specific words, and the database is only the last stop.
export const GA_SENTENCES = Object.freeze({
  // ── The hard-stop triggers (spec §7.2)
  GA_UNBALANCED: "Debits and credits don't match.",
  GA_TOO_FEW_LINES: 'A voucher needs at least two lines.',
  GA_POSTED_IMMUTABLE: "A posted voucher can't be changed or deleted. Reverse it instead.",
  GA_PERIOD_LOCKED: 'That month is locked. Nothing more can be posted to it.',
  GA_PERIOD_CLOSING: 'That month is closing. Only an approved entry can be posted to it.',
  GA_BEFORE_BOOKS: 'That date comes before the books begin. Only the Opening voucher, or a reversal of it, can be dated there.',
  GA_BAD_DATE: "That isn't a valid date. Use a real date, written YYYY-MM-DD.",
  GA_WRONG_BOOK: 'That belongs to a different book. An entry, its ledgers and its month must all be in the same book.',
  GA_LEDGER_INACTIVE: 'That ledger is switched off and takes no new postings.',
  GA_SYSTEM_LEDGER: 'That ledger is kept for system entries only.',
  GA_AUDIT_APPEND_ONLY: 'The audit log is append-only. Its rows are never edited or deleted.',
  GA_COMMENT_APPEND_ONLY: 'Comments are append-only. A comment is never edited or deleted: add another one to correct it.',
  GA_NO_TRUNCATE: 'Vouchers, their lines and the audit log can never be emptied.',
  // The slices' hard stops (their own migrations, design 2026-11-20 §9)
  GA_MEMO_VOUCHER: 'A memorandum voucher, like an optional one, stays out of the books. Convert it to a regular voucher first, then submit it.',
  GA_NOT_INTEGRATED: 'A filing is confirmed only by an integration set up for this book. Record a return filed on the government portal as filed outside.',
  GA_RECON_COMPLETED: 'A completed bank reconciliation is never changed or deleted. Complete a new one as on the day.',
  GA_LINK_MOVE: "A document's link to a record is never moved. Take the document off the record and attach it where it belongs.",
  GA_DOCUMENT_FIXED: "A document's file is kept exactly as it was uploaded. Upload a corrected file as a new document.",
  GA_ADJUSTMENT_FINAL: 'A consolidation adjustment is never changed or deleted. Void it, with a reason, and make it again.',
  GA_BAD_REVERSAL: 'A reversal must mirror every line of a posted voucher in the same book, and that voucher must be marked as reversed by it. An Opening voucher is reversed as at its own date, and that reversal is never reversed itself: a new opening is built instead.',
  // The GST portal link's (20261121120000_ga_gst_link.sql): its request log kept as it happened, and test results kept apart from real ones
  GA_REQUEST_LOGGED: "The GST link's request log is kept as it happened: a request is never deleted, and its answer is written once.",
  GA_TEST_APART: 'Test and sandbox results are kept apart from real ones: a test result never stands for a live one.',

  // ── The constraints
  GA_OPENING_EXISTS: 'This book already has an Opening voucher. Reverse it before posting another.',
  GA_ALREADY_REVERSED: 'That voucher has already been reversed.',
  GA_SOURCE_POSTED: 'That document has already been posted to the books.',
  GA_DUPLICATE_NAME: 'That name is already used in this book. Capital letters make no difference.',
  GA_DUPLICATE_CODE: 'Another ledger in this book already has that code.',
  GA_PARTY_LINKED: 'That customer or vendor is already linked to another ledger in this book.',
  GA_BAD_LINE: 'A line needs a debit or a credit amount, not both and not neither.',
  GA_BAD_AMOUNT: "That isn't a valid amount.",
  GA_IN_USE: "That is still in use, so it can't be deleted.",

  // ── The app's own refusals, from the routes and the modules behind them
  GA_FORBIDDEN: "This login isn't allowed to do that in these books. Ask the MD.",
  GA_NOT_MAKER: 'Only the person who made this entry can do that.',
  GA_NOT_FOUND: 'That could not be found.',
  GA_BAD_INPUT: "Something in that request isn't right. Check it and try again.",
  GA_REASON_REQUIRED: 'A reason is required.',
  GA_NO_PERIOD: 'No financial year covers that date — add it in General Accounting → Setup → Months & Years.',
  GA_SHAPE: "These lines don't suit this type of voucher.",
  GA_NOT_DRAFT: 'This entry is no longer a draft.',
  GA_NOT_SUBMITTED: "This entry isn't waiting for approval.",
  GA_NOT_POSTED: "This voucher isn't posted.",
  GA_OWN_VOUCHER: "You can't approve an entry you made yourself.",
  GA_CHANGED: 'This entry changed while you were working on it. Reload it and try again.',
  GA_EXISTS: 'That already exists.',
  GA_BAD_TRANSITION: "A month can't move from its present status to that one.",
  GA_LAST_ADMIN: 'Every book needs at least one General Accounting Admin. Make someone else an admin first.',
  GA_TIE_OUT: "The Tally figures don't tie out, so the Opening voucher can't be built.",
  GA_DUPLICATE_KEY: 'That form was already saved by someone else. Reload and try again.',

  // ── The GST portal link's refusals (ga-gst-link.js, design 2026-11-21)
  GA_LINK_OFF: 'The GST link is off for this book. An admin chooses a mode in Compliance › Connectors.',
  GA_GSP_NOT_READY: "The GST link's provider is not ready on this server, so nothing was sent. Compliance › Connectors says what is missing.",
  GA_GSP_KEY: "The server's key for GST logins (GA_GSP_TOKEN_KEY) is missing or has changed, so a login cannot be kept or read. Set the key, then connect the login again.",
  GA_GSP_REFUSED: 'The GST system refused that. Its reason is kept with the request.',
  GA_GSP_FAILED: 'The GST system did not answer, so nothing is known to have happened there. Look at the request list, then try again.',
  GA_LINK_BUSY: 'That was sent a moment ago and its answer has not come back yet. Look at the request list in a moment.',
  GA_LINK_MODE_CHANGED: "The GST link's mode changed while this was being prepared, so nothing was sent. Look at the mode, then try again.",
  // ── and its returns flows' (ga-gst-returns.js, plan Task 2)
  GA_GST_NOT_SENT: 'This return has not been sent to the GST portal in this mode yet. Send it first: General Accounting files only what it has sent.',
  GA_GST_CHANGED: 'The books have changed since this return was sent to the GST portal. Send it again, or file what was sent.',
  GA_GST_SETOFF_PENDING: 'The GST portal shows tax payable on GSTR-3B that is not set off yet. Set off the liability and pay the tax on the GST portal first, then file GSTR-3B here.',
  GA_NOT_KEPT: 'The GST system accepted this, but General Accounting could not keep what it answered. Send it again with the same key to keep it: the GST system is not asked again.',
  // ── and its IRNs and e-way bills' (ga-gst-docs.js, plan Task 4)
  GA_GST_DOC_KIND: 'An IRN is got for a posted sales invoice, credit note or debit note with GST on it, and an e-way bill for a posted sales invoice: this voucher is not one.',
  GA_GST_DOC_NO: 'The IRP and the e-way bill system take a document number of at most 16 characters, in letters, digits, / and - (for the IRP starting with a letter or a digit 1 to 9). This document\'s number as issued is not one.',
  GA_GST_DOC_MISSING: 'The IRP or the e-way bill system needs what the books do not hold for this document. Send it with the request, or fill it in where the books keep it, then ask again.',
  // ── and the IRN guards of General Accounting's own invoicing (design 2026-11-21-ga-own-invoicing §8.11): a voucher imported from Tally or a
  //    spreadsheet gets no request, and the IRP's duplicate whose IRN can't be told to be this invoice's keeps nothing
  GA_GST_DOC_IMPORTED: 'This voucher was imported, and the system it came from made its IRN and e-way bill or chose not to. A second request would put a second document on the GST portal.',
  GA_IRN_NUMBER_USED: "The IRP already has an IRN under this document's number, and General Accounting can't tell it is this invoice's, so nothing is kept.",
  // ── and what an active IRN or e-way bill holds still (§8.12): an invoice's address, and its Cancel and re-enter
  GA_DOC_ACTIVE: 'This invoice has an active IRN or e-way bill on the GST portal, which carries what was asked to change. Cancel it first.',
  // ── and the ERP integration next to General Accounting's own entries (§8.18, ruling R10): the same document could be booked twice
  GA_DOUBLE_BOOKING: 'The ERP integration books these documents in this book too, so the same one could be booked twice. An admin confirms to go ahead.',

  // ── GSTN's HSN/SAC list (ga-hsn-directory.js, design 2026-11-21 §D): its file not downloaded (slow, refused, too large, not a workbook),
  //    and a file that is not GSTN's list. The HSN/SAC panel says both beside its buttons (api.js HANDLED_BY).
  GA_HSN_DOWNLOAD_FAILED: "GSTN's file could not be downloaded just now. Download it from the GST portal and upload it here.",
  GA_HSN_BAD_FILE: "That file is not GSTN's HSN/SAC list. Download HSN_SAC.xlsx from the GST portal and upload it as it came.",

  // ── The fault nobody planned for: what every other error becomes (see the header)
  GA_SERVER_ERROR: 'Something went wrong in General Accounting. Please try again, and tell the MD if it keeps happening.',
});

// The plain sentence for a code, or `otherwise` when it has none. Own properties only: a code is data, and
// 'constructor' is not a sentence.
const gaSentence = (code, otherwise) => (Object.hasOwn(GA_SENTENCES, code) ? GA_SENTENCES[code] : otherwise);

// A refusal. `message` is the sentence the screen shows; left out, it is the code's plain sentence.
// `extra` is structured detail for the screen (a list of problems, say) and goes into `body` only.
export function gaError(status, code, message, extra = {}) {
  return Object.assign(new Error(message || gaSentence(code, code)), { status, body: { code, ...extra } });
}

// ── The database's refusals ──────────────────────────────────────────────────────────────────
// Unique violations (SQLSTATE 23505), by the name of the index or constraint, which is what pg reports.
// The partial unique indexes carry the names the migration gave them. The UNIQUE on a column carries
// Postgres' default name, <table>_<column>_key, which ga-pg-schema.test.js pins. An entry is a code, or
// [code, field, sentence] where one refusal code serves several kinds of record: the sentence says which,
// and `field` (when the refusal is about one field of a form) goes in the body, where a form looks for it
// (setup.js gaProblemField).
const GA_UNIQUE = {
  ga_vouchers_one_live_opening: 'GA_OPENING_EXISTS',
  ga_vouchers_one_reversal: 'GA_ALREADY_REVERSED',
  ga_vouchers_reversed_by_id_key: 'GA_ALREADY_REVERSED',
  ga_vouchers_one_live_source: 'GA_SOURCE_POSTED',
  ga_groups_book_name_key: 'GA_DUPLICATE_NAME',
  ga_ledgers_book_name_key: 'GA_DUPLICATE_NAME',
  ga_ledgers_book_code_key: 'GA_DUPLICATE_CODE',
  ga_ledgers_party_key: 'GA_PARTY_LINKED',
  // The Foundation's (migration 20261120130000_ga_extensions.sql): a Tally GUID or other text key live once per book, and a
  // party's live bill reference once per side.
  ga_vouchers_one_live_source_key: 'GA_SOURCE_POSTED',
  ga_bills_live_ref_key: 'GA_EXISTS',
  // The slices' (design §9). Each slice checks first, in its own words; the database is the last stop, for two saves that crossed.
  // A dimension's code and a dimension value's are the Foundation's UNIQUEs, the planning slice checks them.
  ga_dimensions_book_id_code_key: ['GA_DUPLICATE_CODE', 'code', 'Another dimension of this book already has that code.'],
  ga_dimension_values_dimension_id_code_key: ['GA_DUPLICATE_CODE', 'code', 'Another value of this dimension already has that code.'],
  ga_budgets_name_version_key: ['GA_DUPLICATE_NAME', 'name', 'This year already has a budget of that name and version.'],
  ga_tds_certificates_no_key: ['GA_EXISTS', 'certificate_no', 'That party already has a lower-deduction certificate of that number.'],
  ga_bank_accounts_ledger_id_key: ['GA_EXISTS', 'ledger_id', 'That ledger is already a bank or cash account.'],
  ga_bank_beneficiaries_book_ledger_key: ['GA_EXISTS', 'ledger_id', "That party's bank details are already recorded."],
  ga_bank_clearances_live_key: ['GA_EXISTS', null, 'That entry is already marked as cleared by the bank.'],
  ga_cheques_issued_no_key: ['GA_EXISTS', 'cheque_no', 'A cheque of that number has already been issued from this account.'],
  ga_cheques_live_voucher_key: ['GA_EXISTS', null, 'That voucher already has a cheque.'],
  ga_payment_batch_items_live_key: ['GA_EXISTS', null, 'That payment is already in a bank payment file.'],
  // A form's save key (client_key) twice: the same form saved twice, which the app answers with the first save.
  ga_bank_statements_client_key: 'GA_DUPLICATE_KEY',
  ga_bank_recons_client_key: 'GA_DUPLICATE_KEY',
  ga_cheques_client_key: 'GA_DUPLICATE_KEY',
  ga_deposit_slips_client_key: 'GA_DUPLICATE_KEY',
  ga_payment_batches_client_key: 'GA_DUPLICATE_KEY',
  ga_cash_counts_client_key: 'GA_DUPLICATE_KEY',
  ga_saved_views_name_key: ['GA_DUPLICATE_NAME', 'name', 'You already have a view of this report with that name.'],
  ga_number_series_book_year_type_key: ['GA_EXISTS', null, 'That voucher type already has a numbering series for this year. Change that one instead.'],
  ga_asset_categories_book_id_code_key: ['GA_DUPLICATE_CODE', 'code', 'Another asset category of this book already has that code.'],
  ga_assets_book_id_code_key: ['GA_DUPLICATE_CODE', 'code', 'Another asset of this book already has that code.'],
  ga_asset_transfers_one_a_day: ['GA_EXISTS', 'transfer_date', 'That asset has already been moved on that day.'],
  // The GST portal link's (design 2026-11-21): one connected login, one active IRN and e-way bill a voucher, each per mode.
  ga_gst_logins_one_connected: ['GA_EXISTS', null, 'That GSTIN already has a login connected to that system in this mode. Disconnect it first.'],
  ga_einvoices_one_active: ['GA_EXISTS', null, 'That voucher already has an active IRN in this mode.'],
  ga_einvoices_irn_key: ['GA_EXISTS', null, 'That IRN is already recorded in this book.'],
  ga_ewaybills_one_active: ['GA_EXISTS', null, 'That voucher already has an active e-way bill in this mode.'],
  ga_ewaybills_no_key: ['GA_EXISTS', null, 'That e-way bill number is already recorded in this book.'],
  // GA's own invoicing (20261123120000_ga_trade.sql): one active item posting rule for a purpose, a supply and a rate.
  ga_item_ledger_rules_one: ['GA_EXISTS', 'purpose', 'A rule for that purpose, supply and rate is in force already: change that one instead.'],
  // Tally's items and orders through the import (20261127120000_ga_tally_items.sql): one live order per Tally source in a book.
  ga_sales_orders_one_source: ['GA_EXISTS', null, 'That Tally order is already in the books.'],
};

// CHECK violations (23514): [status, code]. A line that is not exactly one side is the same refusal the
// app makes in gaBalanceProblem (409). A NaN total, or a NaN approval limit, is a bad amount, which the app
// answers 400. The CHECKs the app never meets (a voucher's posted shape, a draft marked reversed, a reversal
// that is not a journal) are bugs in whatever wrote them, and leave as the one fixed 500.
const GA_CHECKS = {
  ga_voucher_lines_one_side: [409, 'GA_BAD_LINE'],
  ga_vouchers_total_check: [400, 'GA_BAD_AMOUNT'],
  ga_approval_rules_limit_not_nan: [400, 'GA_BAD_AMOUNT'],
};

// Foreign keys (23503) that mean "another book's" when a row is written pointing across books: every composite key
// (<id>, book_id) → (id, book_id) of the General Accounting migrations (ga-errors.test.js reads them all off the files).
const GA_BOOK_FKS = new Set(['ga_voucher_lines_ledger_book_fk', 'ga_ledgers_group_book_fk', 'ga_voucher_lines_voucher_book_fk',
  // the Foundation's: a tax row and its voucher, a bill and a bank account and their ledger, a dimension value and its
  // dimension, a document link and its document, each held in one book
  'ga_voucher_taxes_voucher_book_fk', 'ga_bills_ledger_book_fk', 'ga_bank_accounts_ledger_book_fk', 'ga_dimension_values_dimension_book_fk',
  'ga_links_document_book_fk',
  // the slices' (design §9): planning, receivables and payables, banking, reports, intake, core, fixed assets
  'ga_auto_reversals_voucher_book_fk',
  'ga_arap_forms_party_book_fk', 'ga_arap_forms_voucher_book_fk', 'ga_arap_party_terms_ledger_book_fk', 'ga_tds_certificates_ledger_book_fk',
  'ga_bank_beneficiaries_ledger_book_fk', 'ga_bank_clearances_account_book_fk', 'ga_bank_clearances_voucher_book_fk',
  'ga_cash_counts_account_book_fk', 'ga_cheque_books_account_book_fk', 'ga_cheques_account_book_fk', 'ga_cheques_cheque_book_fk',
  'ga_cheques_party_book_fk', 'ga_cheques_slip_book_fk', 'ga_cheques_voucher_book_fk', 'ga_deposit_slips_account_book_fk',
  'ga_deposit_slips_cash_ledger_book_fk', 'ga_deposit_slips_contra_book_fk', 'ga_payment_batch_items_batch_book_fk',
  'ga_payment_batch_items_voucher_book_fk', 'ga_payment_batches_account_book_fk',
  'ga_closing_stock_change_ledger_book_fk', 'ga_closing_stock_stock_ledger_book_fk',
  'ga_import_maps_group_book_fk', 'ga_import_maps_ledger_book_fk',
  'ga_consolidation_lines_ledger_book_fk',
  'ga_asset_categories_accum_ledger_fk', 'ga_asset_categories_asset_ledger_fk', 'ga_asset_categories_expense_ledger_fk',
  'ga_asset_categories_gain_ledger_fk', 'ga_asset_categories_loss_ledger_fk', 'ga_asset_disposals_asset_book_fk',
  'ga_asset_disposals_proceeds_ledger_fk', 'ga_asset_disposals_voucher_book_fk', 'ga_asset_transfers_asset_book_fk',
  'ga_assets_category_book_fk', 'ga_assets_source_voucher_fk', 'ga_assets_vendor_ledger_fk', 'ga_dep_run_lines_asset_book_fk',
  'ga_dep_run_lines_run_book_fk', 'ga_dep_runs_voucher_book_fk',
  // the GST portal link's: a login, an e-invoice and an e-way bill, and the voucher and the request each belongs to
  'ga_gst_logins_request_book_fk', 'ga_einvoices_voucher_book_fk', 'ga_einvoices_request_book_fk', 'ga_ewaybills_voucher_book_fk',
  'ga_ewaybills_request_book_fk',
  // GA's own invoicing (20261123120000_ga_trade.sql)
  'ga_party_addresses_ledger_book_fk', 'ga_item_ledger_rules_ledger_book_fk', 'ga_sales_orders_party_book_fk',
  'ga_sales_order_lines_order_book_fk', 'ga_arap_lines_voucher_book_fk', 'ga_arap_lines_ledger_book_fk', 'ga_arap_lines_order_line_book_fk',
  'ga_arap_lines_against_book_fk', 'ga_arap_details_voucher_book_fk', 'ga_arap_detail_updates_voucher_book_fk',
  // Tally's items and orders through the import (20261127120000_ga_tally_items.sql): a staged order and the GA order it became
  'ga_import_orders_order_book_fk']);

// The GST portal link's other composite keys: a row the link wrote points at its request through (request_id, mode) as well, so a test or
// sandbox request never stands behind a live row (design 2026-11-21, "test results are kept apart"). Written across modes: GA_TEST_APART.
const GA_MODE_FKS = new Set(['ga_gst_logins_request_mode_fk', 'ga_einvoices_request_mode_fk', 'ga_ewaybills_request_mode_fk']);

// A foreign key breaks in two directions, and one constraint can break both ways. A ledger written with
// another book's group is refused as it is written; a group that still has ledgers under it is refused
// as it is deleted, by the very same ga_ledgers_group_book_fk. Only the wording tells them apart.
const gaStillReferenced = e => /^update or delete on table /.test(e.message) || /is still referenced from table/.test(e.detail);

// What a database error means to General Accounting: [status, code, field, sentence] (the last two only where the mapping
// names them), or null when General Accounting has no word for it.
function gaDbMeaning(e) {
  if (e === null || typeof e !== 'object') return null;
  const fromTrigger = typeof e.detail === 'string' ? /^(GA_[A-Z0-9_]+)/.exec(e.detail) : null;
  if (fromTrigger) return [409, fromTrigger[1]];
  switch (e.code) {
    case '23505': {
      if (!Object.hasOwn(GA_UNIQUE, e.constraint)) return null;
      const meant = GA_UNIQUE[e.constraint];
      return Array.isArray(meant) ? [409, ...meant] : [409, meant];
    }
    case '23514': return Object.hasOwn(GA_CHECKS, e.constraint) ? GA_CHECKS[e.constraint] : null;
    case '23503':
      if (gaStillReferenced(e)) return [409, 'GA_IN_USE'];
      if (GA_MODE_FKS.has(e.constraint)) return [409, 'GA_TEST_APART'];
      return GA_BOOK_FKS.has(e.constraint) ? [409, 'GA_WRONG_BOOK'] : null;
    default: return null;
  }
}

// A business error already says what it has to say: it carries an HTTP error status (gaError, gaRequire's
// 403, a helper's own). A status that is no HTTP error status, a string or NaN or 200, is just a field.
const gaIsBusinessError = e => e !== null && typeof e === 'object' && Number.isInteger(e.status) && e.status >= 400 && e.status <= 599;

// The original error rides along as `cause`, and not as an enumerable field (the Error constructor's own
// `cause` option makes it the same): nothing that copies or serialises the refusal, a spread or
// JSON.stringify, can then carry the database's words to a browser. util.inspect prints it as [cause].
const gaCaused = (refusal, original) => Object.defineProperty(refusal, 'cause', { value: original, writable: true, configurable: true });

// Whatever a route's catch has caught, as the refusal the central handler will send.
//   - A business error (an HTTP error status) comes back as it is, so mapping twice maps once.
//   - A hard-stop trigger names its code in DETAIL (GA_UNBALANCED, GA_PERIOD_LOCKED, …): 409. A code
//     with no sentence yet still goes out as that code, saying what the trigger said; the triggers are ours.
//   - A unique, check or foreign-key violation General Accounting knows by name is mapped as listed above.
//   - Anything else, the database's other errors, a connection fault, a bug, something thrown that is not
//     even an Error, is the one fixed 500, GA_SERVER_ERROR.
export function gaMapDbError(e) {
  if (gaIsBusinessError(e)) return e;
  const meaning = gaDbMeaning(e);
  if (!meaning) return gaCaused(gaError(500, 'GA_SERVER_ERROR'), e);
  const [status, code, field = null, sentence = null] = meaning;
  return gaCaused(gaError(status, code, sentence || gaSentence(code, e.message), field ? { field } : {}), e);
}
