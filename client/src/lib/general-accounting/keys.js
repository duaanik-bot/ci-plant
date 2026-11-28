// General Accounting's binding table (master design 2026-11-20 §5): every key of Anik's Tally list
// (docs/superpowers/specs/2026-11-20-ga-shortcuts-PARKED-prompt-4.md, in its order, one row per item), what General Accounting
// does with it, where, and its status:
//
//   bound     General Accounting has the feature and binds Tally's key to it. `by` says who binds it: 'shell' (this table's own
//             keys, installed by the shell on every General Accounting screen), 'browser' (the browser's own behaviour, which
//             General Accounting keeps), or the slice whose screen has the feature (S1…S10: that screen binds the key with
//             useGaHotkeys, and the shortcut sheet shows it live once it does).
//   erp       the record lives in an ERP module, not in General Accounting (orders, dispatch, GRN, stock, payroll): the key opens the
//             ERP's own screen (`to`), so nothing is entered twice (master §1.1).
//   none      General Accounting does not have it (yet, or ever): no key. Anik: never a key for something we lack. `note` says why.
//   reserved  General Accounting has the feature but Chrome on Windows will not give the key to a page (keymatch.js
//             GA_BROWSER_RESERVED); `key` is the alternative, shown on the shortcut sheet.
//
// Tally's keys were checked against TallyPrime's own help (help.tallysolutions.com, "Keyboard Shortcuts in TallyPrime", page dated
// 2026-09-24): every key in sections 1 and 2 of the list is TallyPrime's. `note` records where the help says something more
// (the Tally.ERP 9 key a CA may still have in their fingers, a key that changed between releases).
//
// GA_EXTRA_KEYS are General Accounting's own features, which Tally does not have: each has a key Tally uses for nothing (the
// Ctrl+Alt letters Tally leaves free, Shift with an F-key), so a Tally hand never hits one by accident. GA_SCREEN_KEYS are the keys
// a screen binds for a feature of its own (a cash count, a record's share menu, an asset's transfer): that screen's alone.
//
// Pure ESM, no React, no DOM: the server tests import it by relative path, with keymatch.js and nav.js beside it.
import { GA_BROWSER_RESERVED, gaNormKey } from './keymatch.js';
import { GA_BASE, gaPath } from './nav.js';

export const GA_KEY_STATUS = Object.freeze({
  bound: Object.freeze({ label: 'Bound', hint: 'General Accounting has it, on this key' }),
  erp: Object.freeze({ label: 'ERP screen', hint: "opens the ERP's own screen, where the record is kept" }),
  none: Object.freeze({ label: 'Not in General Accounting', hint: 'no key: General Accounting does not have this' }),
  reserved: Object.freeze({ label: 'Browser key', hint: 'the browser keeps this key; use the alternative' }),
});

export const GA_KEY_SECTIONS = Object.freeze([
  [1, 'Open vouchers'], [2, 'Global'], [3, 'Navigation'], [4, 'Vouchers & masters'], [5, 'Reports'], [6, 'GST reports'], [7, 'IMS'],
  [8, 'e-Invoice & e-Way Bill'], [9, 'Cheques'], [10, 'Connected banking'], [11, 'Bank reconciliation'], [12, 'e-Payments'],
  [13, 'AI document import'], [14, 'Dashboard'], [15, 'Notifications'], [16, 'Backup'], [17, 'E-mail'], [18, 'Invoice templates'],
  [19, 'Import data'], [20, 'Currency symbols'], [21, 'B2B invoice-exchange plug-in'], [22, 'Lending services'],
].map(([no, title]) => Object.freeze({ no, title })));

// The shell's own scope name: what the shortcut sheet groups the shell's keys under.
export const GA_SHELL_SCOPE = 'General Accounting';

// The shell's handlers by name: what a key row, a menu item or a palette entry may `run` (components/general-accounting/shell/
// ShellKeys.jsx implements each; a test holds the two together). A row with `to` and no `run` opens that path.
export const GA_SHELL_RUNS = Object.freeze([
  'goTo', 'switchTo', 'find', 'vouchersList', 'sheet', 'sheetHere', 'notifications', 'back', 'date', 'period', 'switchBook',
  'menuCompany', 'menuData', 'menuExchange', 'menuImport', 'menuExport', 'menuShare', 'menuPrint', 'shareEmail', 'shareWhatsApp',
  'copyLink', 'print', 'exportScreen', 'attention', 'create', 'alter', 'ledgerList',
]);

// Where a row's `to` leads: a path of General Accounting (no leading '/': under GA_BASE) or an ERP path (a leading '/').
export const gaKeyTarget = to => (typeof to !== 'string' ? null : to.startsWith('/') ? to : gaPath(to));
export const gaIsErpTarget = to => typeof to === 'string' && to.startsWith('/') && !to.startsWith(GA_BASE);

const ROW = (section, item, does, tally, status, more = {}) => Object.freeze({ section, item, does, tally, status, ...more });
const SHELL = { by: 'shell', scope: GA_SHELL_SCOPE };
const NO = note => ({ note });
const W3_BANK = "Connected banking needs the bank's own interface and an agreement with the bank (W3). Statements are uploaded instead (Banking › Import statement).";
const B2B = 'The invoice-exchange network between buyer and seller is not connected (W3); e-invoices are prepared as files for the portal.';
const LENDING = 'Lending services are outside General Accounting.';
const TEMPLATES = "Prints carry the book's letterhead; a template editor is not in this build (W2).";
const MAILER = 'Sending mail needs a mail provider (W3). Ctrl+M opens your own mail program with a link to the screen.';

export const GA_KEY_ROWS = Object.freeze([
  // ── 1. Open vouchers ── TallyPrime's keys, as Anik's list gives them. A new voucher opens over the screen it was asked from, and
  //    Esc returns there.
  ROW(1, 'Contra F4', 'Contra', 'F4', 'bound', { ...SHELL, key: 'F4', action: 'New Contra voucher', to: 'vouchers/new/contra' }),
  ROW(1, 'Payment F5', 'Payment', 'F5', 'bound', { ...SHELL, key: 'F5', action: 'New Payment voucher', to: 'vouchers/new/payment',
    note: "F5 is also the browser's Reload: General Accounting keeps it while the page has the keyboard (click into the page if the address bar has it)." }),
  ROW(1, 'Receipt F6', 'Receipt', 'F6', 'bound', { ...SHELL, key: 'F6', action: 'New Receipt voucher', to: 'vouchers/new/receipt',
    note: "F6 is also the browser's move-to-address-bar key: General Accounting keeps it while the page has the keyboard." }),
  ROW(1, 'Journal F7', 'Journal', 'F7', 'bound', { ...SHELL, key: 'F7', action: 'New Journal voucher', to: 'vouchers/new/journal' }),
  ROW(1, 'Sales F8', 'Sales', 'F8', 'bound', { ...SHELL, key: 'F8', action: 'New Sales invoice', to: 'vouchers/new/sales' }),
  ROW(1, 'Purchase F9', 'Purchase', 'F9', 'bound', { ...SHELL, key: 'F9', action: 'New Purchase bill', to: 'vouchers/new/purchase' }),
  ROW(1, 'Credit Note Alt+F6', 'Credit Note', 'Alt+F6', 'bound', { ...SHELL, key: 'Alt+F6', action: 'New Credit Note', to: 'vouchers/new/credit_note',
    note: 'TallyPrime: Alt+F6. Tally.ERP 9 used Ctrl+F8, which TallyPrime (and General Accounting) gives to the Sales Order.' }),
  ROW(1, 'Debit Note Alt+F5', 'Debit Note', 'Alt+F5', 'bound', { ...SHELL, key: 'Alt+F5', action: 'New Debit Note', to: 'vouchers/new/debit_note',
    note: 'TallyPrime: Alt+F5. Tally.ERP 9 used Ctrl+F9, which TallyPrime (and General Accounting) gives to the Purchase Order. In a report Alt+F5 switches detailed/condensed instead, as in TallyPrime.' }),
  ROW(1, 'Stock Journal Alt+F7', 'Stock Journal', 'Alt+F7', 'erp', { ...SHELL, key: 'Alt+F7', action: "Warehouse: stock adjustments and the movement ledger (ERP)", to: '/inventory',
    note: 'Stock is kept in the ERP (Warehouse), never in General Accounting; its adjustments are made there.' }),
  ROW(1, 'Physical Stock Ctrl+F7', 'Physical Stock', 'Ctrl+F7', 'erp', { ...SHELL, key: 'Ctrl+F7', action: 'Board Stock Verification: record the physical count (ERP)', to: '/production/board-stock-verification',
    note: "Tally.ERP 9 used Alt+F10. The ERP's verification records the count; a correction is the Warehouse's stock adjustment (Alt+F7)." }),
  ROW(1, 'Delivery Note Alt+F8', 'Delivery Note', 'Alt+F8', 'erp', { ...SHELL, key: 'Alt+F8', action: 'Dispatch Register: delivery challans (ERP)', to: '/dispatch-invoice?tab=register' }),
  ROW(1, 'Receipt Note Alt+F9', 'Receipt Note', 'Alt+F9', 'erp', { ...SHELL, key: 'Alt+F9', action: 'Procurement: GRN / QC (ERP)', to: '/procurement',
    note: 'Opens Procurement; the goods receipts are its GRN / QC tab.' }),
  ROW(1, 'Sales Order Ctrl+F8', 'Sales Order', 'Ctrl+F8', 'bound', { ...SHELL, key: 'Ctrl+F8', action: 'Sales order: a new one (General Accounting)', to: 'sales-orders/new',
    note: "General Accounting keeps the customers' orders it bills (own invoicing); the ERP's own order book is Orders in the ERP, in the Vouchers menu." }),
  ROW(1, 'Purchase Order Ctrl+F9', 'Purchase Order', 'Ctrl+F9', 'erp', { ...SHELL, key: 'Ctrl+F9', action: 'Procurement: purchase orders (ERP)', to: '/procurement',
    note: 'Opens Procurement; the orders are its Purchase Orders tab. (Tally.ERP 9 used Ctrl+F9 for the Debit Note.)' }),
  ROW(1, 'Rejection In Ctrl+F6', 'Rejection In', 'Ctrl+F6', 'none', NO('The ERP has no screen for goods a customer returns, so there is nothing to open.')),
  ROW(1, 'Rejection Out Ctrl+F5', 'Rejection Out', 'Ctrl+F5', 'erp', { ...SHELL, key: 'Ctrl+F5', action: 'Procurement: GRN / QC, reject a batch (ERP)', to: '/procurement',
    note: "Tally.ERP 9 used Alt+F6. Ctrl+F5 is also the browser's hard reload: General Accounting keeps it while the page has the keyboard." }),
  ROW(1, 'Payroll Ctrl+F4', 'Payroll', 'Ctrl+F4', 'reserved', { ...SHELL, key: 'Shift+F4', action: 'HR & Payroll: the month’s payroll (ERP)', to: '/hr?tab=payroll',
    note: 'Chrome on Windows closes the tab on Ctrl+F4 and gives the page no say, so payroll is Shift+F4 here. Payroll itself is the ERP’s HR module; General Accounting posts its results.' }),
  ROW(1, 'List of all vouchers/masters F10', 'List of all vouchers and masters', 'F10', 'bound', { ...SHELL, key: 'F10', action: 'Vouchers & masters: pick a voucher type or a master', run: 'vouchersList' }),

  // ── 2. Global
  ROW(2, 'Help article Ctrl+F1', 'Help article for the screen', 'Ctrl+F1', 'bound', { ...SHELL, key: 'Ctrl+F1', action: "This screen's keys (the shortcut sheet, this screen first)", run: 'sheetHere',
    note: 'General Accounting has no help articles; the sheet is its help.' }),
  ROW(2, 'Help menu F1', 'Help menu', 'F1', 'bound', { ...SHELL, key: 'F1', action: 'The shortcut sheet (also ?)', run: 'sheet' }),
  ROW(2, 'Notifications Ctrl+Alt+N', 'Notifications', 'Ctrl+Alt+N', 'bound', { ...SHELL, key: 'Ctrl+Alt+N', action: "Notifications (the ERP's bell: approvals and decisions arrive there)", run: 'notifications' }),
  ROW(2, 'Back/close/clear Esc', 'Back, close, clear', 'Esc', 'bound', { ...SHELL, key: 'Esc', action: 'Close the dialog; leave the field; else back to the screen before (towards the Gateway)', run: 'back' }),
  ROW(2, 'Accept/save Ctrl+A', 'Accept, save', 'Ctrl+A', 'bound', { by: 'S1', scope: 'Voucher entry and forms', key: 'Ctrl+A', action: 'Save the voucher or the form',
    note: "Every General Accounting form takes it (master §3). Outside a form Ctrl+A stays the browser's Select all." }),
  ROW(2, 'Exit screen/app Ctrl+Q', 'Exit screen or app', 'Ctrl+Q', 'reserved', { ...SHELL, key: 'Esc', action: 'Leave the screen (Esc)', run: 'back',
    note: 'Ctrl+Q belongs to the browser; Esc leaves a screen. Close the tab to leave the app: every saved change is already in the books.' }),
  ROW(2, 'Quit Alt+F4', 'Quit', 'Alt+F4', 'reserved', { scope: GA_SHELL_SCOPE, by: 'browser', key: null, action: 'The browser closes its window; nothing to do in General Accounting',
    note: 'Alt+F4 is Windows’ own key. Closing the window is quitting; nothing is lost, as every saved change is already in the books.' }),
  ROW(2, 'Go To (open report, create master/voucher) Alt+G', 'Go To', 'Alt+G', 'bound', { ...SHELL, key: 'Alt+G', action: 'Go To: any screen, report, master, voucher or action (Esc comes back here)', run: 'goTo' }),
  ROW(2, 'Switch To Ctrl+G', 'Switch To', 'Ctrl+G', 'bound', { ...SHELL, key: 'Ctrl+G', action: 'Switch To: the same list; this screen is closed, not kept behind', run: 'switchTo',
    note: "Ctrl+G is also the browser's Find next: General Accounting keeps it." }),
  ROW(2, 'Find bar Alt+F', 'Find bar', 'Alt+F', 'bound', { ...SHELL, key: 'Alt+F', action: 'Find: ledgers, parties (name, GSTIN, PAN), vouchers (number, reference, narration, amount), bills, documents', run: 'find',
    note: "In Chrome Alt+F otherwise opens the browser's menu: General Accounting keeps it." }),
  ROW(2, 'Company menu Alt+K', 'Company menu', 'Alt+K', 'bound', { ...SHELL, key: 'Alt+K', action: 'Book menu: switch book, period, date, features, numbering, year-end, access', run: 'menuCompany' }),
  ROW(2, 'Data menu Alt+Y', 'Data menu', 'Alt+Y', 'bound', { ...SHELL, key: 'Alt+Y', action: 'Data menu: export the book (backup), migrate from Tally', run: 'menuData' }),
  ROW(2, 'Exchange menu Alt+Z', 'Exchange menu', 'Alt+Z', 'bound', { ...SHELL, key: 'Alt+Z', action: 'Exchange menu: postings from the ERP, outside connections', run: 'menuExchange' }),
  ROW(2, 'Import menu Alt+O', 'Import menu', 'Alt+O', 'bound', { ...SHELL, key: 'Alt+O', action: 'Import menu: Tally or Excel masters and vouchers, opening balances, bank statements, documents', run: 'menuImport' }),
  ROW(2, 'Export menu Alt+E', 'Export menu', 'Alt+E', 'bound', { ...SHELL, key: 'Alt+E', action: "Export menu: this screen's export, the whole book", run: 'menuExport' }),
  ROW(2, 'Share menu Alt+M', 'Share menu', 'Alt+M', 'bound', { ...SHELL, key: 'Alt+M', action: 'Share menu: a link to this screen by e-mail or WhatsApp, or copied', run: 'menuShare' }),
  ROW(2, 'Print menu Alt+P', 'Print menu', 'Alt+P', 'bound', { ...SHELL, key: 'Alt+P', action: 'Print menu: this screen', run: 'menuPrint' }),
  ROW(2, 'Export current Ctrl+E', 'Export the current screen', 'Ctrl+E', 'bound', { ...SHELL, key: 'Ctrl+E', action: "This screen's Excel / PDF export (a report's own, else the Export menu)", run: 'menuExport',
    note: 'A report binds Ctrl+E to its own export (S6); elsewhere it opens the Export menu.' }),
  ROW(2, 'E-mail current Ctrl+M', 'E-mail the current screen', 'Ctrl+M', 'bound', { ...SHELL, key: 'Ctrl+M', action: 'E-mail a link to this screen (your own mail program)', run: 'shareEmail',
    note: 'General Accounting sends no mail itself; the link opens for someone with a General Accounting login.' }),
  ROW(2, 'WhatsApp current Ctrl+Alt+W', 'WhatsApp the current screen', 'Ctrl+Alt+W', 'bound', { ...SHELL, key: 'Ctrl+Alt+W', action: 'WhatsApp a link to this screen (opens WhatsApp)', run: 'shareWhatsApp',
    note: 'The link opens for someone with a General Accounting login.' }),
  ROW(2, 'Print current Ctrl+P', 'Print the current screen', 'Ctrl+P', 'bound', { ...SHELL, key: 'Ctrl+P', action: 'Print this screen (a voucher or report prints its own letterhead view)', run: 'print' }),
  ROW(2, 'Company Features F11', 'Company features', 'F11', 'reserved', { ...SHELL, key: 'Shift+F11', action: "The book's features", to: 'setup/features',
    note: "F11 is the browser's full screen. Shift+F11, or Alt+K then F." }),
  ROW(2, 'Configuration of current report F12', 'Configure the current report', 'F12', 'none',
    NO("A report's options sit on its own toolbar, above it; there is no separate configuration screen in this build (and F12 opens the browser's developer tools).")),
  ROW(2, 'Change date (voucher)/period (report) F2', 'Change the date (voucher) or period (report)', 'F2', 'bound', { ...SHELL, key: 'F2', action: 'Change the current date (the voucher form and the reports take F2 for their own date or period)', run: 'date' }),
  ROW(2, 'Change period/company period Alt+F2', 'Change the period', 'Alt+F2', 'bound', { ...SHELL, key: 'Alt+F2', action: 'Change the period every screen opens on', run: 'period' }),
  ROW(2, 'Switch company F3', 'Switch company', 'F3', 'bound', { ...SHELL, key: 'F3', action: 'Switch book (Colour Impressions, Darbi Print Pack: the books this login holds)', run: 'switchBook',
    note: "F3 is also the browser's Find next: General Accounting keeps it." }),
  ROW(2, 'Open company from data path Alt+F3', 'Open a company from a data path', 'Alt+F3', 'none', NO('Every book is in one database; there is no data path to open.')),
  ROW(2, 'Shut companies Ctrl+F3', 'Shut companies', 'Ctrl+F3', 'none', NO('Books are never loaded or shut; there is nothing to close.')),
  ROW(2, 'Display language Ctrl+K', 'Display language', 'Ctrl+K', 'none', NO('General Accounting is in English only.')),
  ROW(2, 'Data-entry language Ctrl+W', 'Data-entry language', 'Ctrl+W', 'none', NO('General Accounting has no data-entry language (and Ctrl+W closes the browser tab).')),
  ROW(2, 'Calculator Ctrl+N', 'Calculator', 'Ctrl+N', 'none', NO('General Accounting has no calculator panel (and Ctrl+N opens a browser window).')),
  ROW(2, 'Hide/show details Alt+T', 'Hide or show details', 'Alt+T', 'none', NO('No such toggle; in a report Alt+F1 switches detailed and condensed.')),
  ROW(2, 'Expand/collapse group Alt+Enter', 'Expand or collapse a group', 'Alt+Enter', 'bound', { by: 'S6', scope: 'Reports', key: 'Alt+Enter', action: 'Open or fold the group (Trial Balance and the statements)' }),
  ROW(2, 'Rewrite data Ctrl+Alt+R', 'Rewrite data', 'Ctrl+Alt+R', 'none', NO('The database checks every entry as it is saved; there is nothing to rewrite.')),
  ROW(2, 'Build information Ctrl+Alt+B', 'Build information', 'Ctrl+Alt+B', 'none', NO('Not in this build.')),
  ROW(2, 'Add-on details Ctrl+Alt+T', 'Add-on details', 'Ctrl+Alt+T', 'none', NO('General Accounting has no add-ons.')),

  // ── 3. Navigation
  ROW(3, 'first/last menu Ctrl+Up/Ctrl+Down', 'First or last menu item', 'Ctrl+Up / Ctrl+Down', 'bound', { by: 'shell', scope: 'Gateway and menus', key: 'Ctrl+Up', also: ['Ctrl+Down'], action: 'First or last item of the menu' }),
  ROW(3, 'left/right-most top menu Ctrl+Left/Ctrl+Right', 'Left- or right-most top menu', 'Ctrl+Left / Ctrl+Right', 'bound', { by: 'shell', scope: 'Gateway and menus', key: 'Ctrl+Left', also: ['Ctrl+Right'], action: 'First or last button of the top menu bar' }),
  ROW(3, 'first line Home, PgUp', 'First line', 'Home, PgUp', 'bound', { by: 'shell', scope: 'Gateway and menus', key: 'Home', also: ['PageUp'], action: 'First line of the list' }),
  ROW(3, 'last line End, PgDn', 'Last line', 'End, PgDn', 'bound', { by: 'shell', scope: 'Gateway and menus', key: 'End', also: ['PageDown'], action: 'Last line of the list' }),
  ROW(3, 'start/end of text Home/End', 'Start or end of text', 'Home / End', 'bound', { by: 'browser', scope: 'Text fields', key: 'Home', also: ['End'], action: "Start or end of the text (the browser's own)" }),
  ROW(3, 'up/down Up/Down', 'Up or down', 'Up / Down', 'bound', { by: 'shell', scope: 'Gateway and menus', key: 'Up', also: ['Down'], action: 'The line above or below; on the Gateway, the item above or below, one column after the next' }),
  ROW(3, 'left/right Left/Right', 'Left or right', 'Left / Right', 'bound', { by: 'shell', scope: 'Gateway and menus', key: 'Left', also: ['Right'], action: 'The group to the left or right; on the Gateway, the column to the left or right (in a field: the character, as usual)' }),
  ROW(3, 'first field/line Ctrl+Home', 'First field or line', 'Ctrl+Home', 'bound', { by: 'S1', scope: 'Voucher entry and forms', key: 'Ctrl+Home', action: 'The first field of the form' }),
  ROW(3, 'last field/line Ctrl+End', 'Last field or line', 'Ctrl+End', 'bound', { by: 'S1', scope: 'Voucher entry and forms', key: 'Ctrl+End', action: 'The last field of the form' }),
  ROW(3, 'next/previous field Tab/Shift+Tab', 'Next or previous field', 'Tab / Shift+Tab', 'bound', { by: 'browser', scope: 'Text fields', key: 'Tab', also: ['Shift+Tab'], action: 'The next or previous field (Enter also moves on in a voucher form)' }),
  ROW(3, 'previous/next saved master or voucher, scroll report PgUp/PgDn', 'Previous or next saved voucher; scroll a report', 'PgUp / PgDn', 'bound', { by: 'browser', scope: 'Reports', key: 'PageUp', also: ['PageDown'], action: 'Scroll the report a page',
    note: 'Stepping to the previous or next voucher from an open one is not in this build.' }),
  ROW(3, 'next/previous item or report date +/−', 'Next or previous item or report date', '+ / −', 'none', NO('Not in this build; F2 changes a report’s period.')),

  // ── 4. Vouchers & masters
  ROW(4, 'Delete voucher Alt+D', 'Delete voucher', 'Alt+D', 'bound', { by: 'S1', scope: 'Voucher view', key: 'Alt+D', action: 'Discard the draft',
    note: 'A posted voucher is never deleted: it is reversed (Alt+X) and, if need be, entered again.' }),
  ROW(4, 'Cancel voucher Alt+X', 'Cancel voucher', 'Alt+X', 'bound', { by: 'S1', scope: 'Voucher view', key: 'Alt+X', action: 'Reverse the posted voucher (and re-enter it if asked)',
    note: "Tally's cancel keeps the number and empties the amounts; General Accounting posts a mirror entry, so the books keep both and say why." }),
  ROW(4, 'Remove line Ctrl+D', 'Remove line', 'Ctrl+D', 'bound', { by: 'S1', scope: 'Voucher entry and forms', key: 'Ctrl+D', action: 'Remove the line' }),
  ROW(4, 'Mark post-dated Ctrl+T', 'Mark post-dated', 'Ctrl+T', 'reserved', { by: 'S5', scope: 'Cheque', key: 'Ctrl+Alt+P', action: 'Mark the cheque post-dated',
    note: 'Ctrl+T opens a browser tab and the page has no say; post-dated cheques are Banking’s (S5).' }),
  ROW(4, 'Mark optional Ctrl+L', 'Mark optional', 'Ctrl+L', 'bound', { by: 'S1', scope: 'Voucher entry and forms', key: 'Ctrl+L', action: 'Make it a memorandum (optional) voucher: kept, never in the books' }),
  ROW(4, 'Change mode (voucher/invoice view) Ctrl+H', 'Change mode (voucher or invoice view)', 'Ctrl+H', 'none', NO('Each voucher type has one form: invoices are entered on the invoice form.')),
  ROW(4, 'Autofill stat vouchers Ctrl+F', 'Autofill statutory vouchers', 'Ctrl+F', 'none', NO('Not in this build.')),
  ROW(4, 'Stat adjustment Alt+J', 'Statutory adjustment', 'Alt+J', 'none', NO('Not in this build.')),
  ROW(4, 'More details Ctrl+I', 'More details', 'Ctrl+I', 'bound', { by: 'S2', scope: 'Invoice, bill, receipt and payment forms', key: 'Ctrl+I', action: 'More details: the fields the form folds away',
    note: 'On a journal or a contra every field is on the form already, each line with its bill details and dimensions.' }),
  ROW(4, 'Stock query Alt+S', 'Stock query', 'Alt+S', 'none', NO('General Accounting vouchers carry no stock items; stock is the Warehouse’s.')),
  ROW(4, 'Create master on the fly Alt+C', 'Create a master on the fly', 'Alt+C', 'bound', { by: 'S1', scope: 'Voucher entry and forms', key: 'Alt+C', action: 'Create a ledger from the ledger picker' }),
  ROW(4, 'Calculator from Amount field Alt+C', 'Calculator from the Amount field', 'Alt+C', 'none', NO('No calculator; in an amount field Alt+C creates a ledger, as everywhere else.')),
  ROW(4, 'Manufacturing journal from Quantity Alt+V', 'Manufacturing journal from Quantity', 'Alt+V', 'none', NO('No quantities in General Accounting; production is the ERP’s.')),
  ROW(4, 'Narration from previous voucher of same party Alt+R', 'Narration from the previous voucher of the same party', 'Alt+R', 'bound', { by: 'S1', scope: 'Voucher entry and forms', key: 'Alt+R', action: 'Put in the narration of the last voucher with this party' }),
  ROW(4, 'of same type Ctrl+R', 'Narration from the previous voucher of the same type', 'Ctrl+R', 'bound', { by: 'S1', scope: 'Voucher entry and forms', key: 'Ctrl+R', action: 'Put in the narration of the last voucher of this type' }),
  ROW(4, 'Related reports during entry Ctrl+O', 'Related reports during entry', 'Ctrl+O', 'none', NO('Not in this build.')),
  ROW(4, 'GST tax analysis during entry Alt+A', 'GST tax analysis during entry', 'Alt+A', 'none', NO("No separate panel: the sales and purchase forms show the GST working (rate, CGST and SGST or IGST, place of supply) beside the lines as they are entered.")),
  ROW(4, 'Pick unused voucher number Ctrl+Alt+U', 'Pick an unused voucher number', 'Ctrl+Alt+U', 'none', NO('Numbers are given when a voucher posts, in order, so there are no gaps to pick from.')),
  ROW(4, 'Edit log Alt+Q', 'Edit log', 'Alt+Q', 'bound', { by: 'S7a', scope: 'Record panel', key: 'Alt+Q', action: "The record's history, with versions compared",
    note: 'On every record with its panel: a voucher, a bill, a reconciliation, a compliance item, a budget, a rule, an asset.' }),
  ROW(4, 'Group company creation Alt+R', 'Group company creation', 'Alt+R', 'none', NO('Consolidation reads the books together (S8); there is no group company to create.')),
  ROW(4, 'Ledger in advance receipt details Alt+L', 'Ledger in advance receipt details', 'Alt+L', 'none', NO("No separate box: a receipt's advance, with its GST, is taken on the receipt form itself, bill-wise as an Advance.")),
  ROW(4, 'Create party from GSTIN / import GSTIN from Excel Alt+L', 'Create a party from its GSTIN; import GSTINs from Excel', 'Alt+L', 'none', NO('Fetching a party by GSTIN needs a GST provider (W3). Parties with GSTINs come in through Migration.')),
  ROW(4, 'Copy Ctrl+C or Ctrl+Alt+C', 'Copy', 'Ctrl+C / Ctrl+Alt+C', 'bound', { by: 'browser', scope: 'Text fields', key: 'Ctrl+C', action: "Copy (the browser's own)" }),
  ROW(4, 'Paste Ctrl+V or Ctrl+Alt+V', 'Paste', 'Ctrl+V / Ctrl+Alt+V', 'bound', { by: 'browser', scope: 'Text fields', key: 'Ctrl+V', action: "Paste (the browser's own)" }),
  ROW(4, 'Remove typed value Backspace', 'Remove the typed value', 'Backspace', 'bound', { by: 'browser', scope: 'Text fields', key: 'Backspace', action: "Remove what was typed (the browser's own)" }),
  ROW(4, 'Copy payment link Ctrl+C', 'Copy a payment link', 'Ctrl+C', 'none', NO('Payment links (UPI) are W2.')),
  ROW(4, 'Employee sample file Alt+W', 'Employee sample file', 'Alt+W', 'none', NO('Employees and payroll are the ERP’s HR module.')),
  ROW(4, 'Payee sample file Alt+B', 'Payee sample file', 'Alt+B', 'none', NO('Not in this build.')),
  ROW(4, 'Resend banking OTP Alt+R', 'Resend the banking OTP', 'Alt+R', 'none', NO(W3_BANK)),
  ROW(4, 'Copy cheque dimensions Alt+B', 'Copy cheque dimensions', 'Alt+B', 'none', NO('Not in this build.')),

  // ── 5. Reports (S6's report screens; the Day Book is the Vouchers page)
  ROW(5, 'Drill down Enter', 'Drill down', 'Enter', 'bound', { by: 'S6', scope: 'Reports', key: 'Enter', action: 'Open the line: group → ledger → voucher → source document' }),
  ROW(5, 'Open voucher/alter master Ctrl+Enter', 'Open the voucher or alter the master', 'Ctrl+Enter', 'bound', { by: 'S10', scope: 'Fixed asset', key: 'Ctrl+Enter', action: 'Alter the fixed asset (its register entry)',
    note: 'In a report, Enter opens the line: a voucher, or a ledger’s statement; a ledger is altered from the chart of accounts (Alt+K, then H).' }),
  ROW(5, 'Insert voucher Alt+I', 'Insert a voucher', 'Alt+I', 'none', NO('Numbers are given at posting, so a voucher is never put between two others.')),
  ROW(5, 'Duplicate voucher Alt+2', 'Duplicate a voucher', 'Alt+2', 'none', NO('Not in this build.')),
  ROW(5, 'Add voucher Alt+A', 'Add a voucher', 'Alt+A', 'bound', { by: 'S1', scope: 'Day Book', key: 'Alt+A', action: 'A new voucher: the list of voucher types (as F10)' }),
  ROW(5, 'Delete entry Alt+D', 'Delete an entry', 'Alt+D', 'none', NO('Open the voucher from the Day Book (Enter): Alt+D discards a draft there, and a posted voucher is reversed instead.')),
  ROW(5, 'Cancel voucher Alt+X', 'Cancel a voucher', 'Alt+X', 'none', NO('Open the voucher from the Day Book (Enter): Alt+X reverses it there.')),
  ROW(5, 'Hide line Ctrl+R', 'Hide a line', 'Ctrl+R', 'bound', { by: 'S6', scope: 'Reports', key: 'Ctrl+R', action: 'Hide the line that has the focus (a statement)' }),
  ROW(5, 'Restore last hidden Ctrl+U', 'Restore the last hidden line', 'Ctrl+U', 'bound', { by: 'S6', scope: 'Reports', key: 'Ctrl+U', action: 'Bring back the line hidden last' }),
  ROW(5, 'Restore all Alt+U', 'Restore all hidden lines', 'Alt+U', 'bound', { by: 'S6', scope: 'Reports', key: 'Alt+U', action: 'Bring back every hidden line' }),
  ROW(5, 'Select/deselect line Space / Shift+Space', 'Select or deselect a line', 'Space / Shift+Space', 'bound', { by: 'S6', scope: 'Reports', key: 'Space', action: 'Select or deselect the line that has the focus (a statement)',
    note: 'Shift+Space is not bound: Space selects and deselects.' }),
  ROW(5, 'Select a run Shift+Space+PgUp/PgDn, Shift+Up/Down', 'Select a run of lines', 'Shift+Space+PgUp/PgDn, Shift+Up/Down', 'none', NO('Not in this build.')),
  ROW(5, 'Select to end/top Ctrl+Shift+End / Ctrl+Shift+Home', 'Select to the end or top', 'Ctrl+Shift+End / Ctrl+Shift+Home', 'none', NO('Not in this build.')),
  ROW(5, 'Invert selection Ctrl+Alt+I', 'Invert the selection', 'Ctrl+Alt+I', 'none', NO('Not in this build.')),
  ROW(5, 'Detailed/condensed Alt+F1 (also Alt+F5)', 'Detailed or condensed', 'Alt+F1 (also Alt+F5)', 'bound', { by: 'S6', scope: 'Reports', key: 'Alt+F1', also: ['Alt+F5'], action: 'Detailed or condensed view (master §3)' }),
  ROW(5, 'Expand/collapse Shift+Enter', 'Expand or collapse', 'Shift+Enter', 'bound', { by: 'S6', scope: 'Reports', key: 'Shift+Enter', action: 'Open or fold the line' }),
  ROW(5, 'Add column Alt+C', 'Add a column', 'Alt+C', 'bound', { by: 'S6', scope: 'Reports', key: 'Alt+C', action: 'Add a period column (master §3)' }),
  ROW(5, 'Alter column Alt+A', 'Alter a column', 'Alt+A', 'none', NO('Not in this build; remove the column and add it again.')),
  ROW(5, 'Delete column Alt+D', 'Delete a column', 'Alt+D', 'bound', { by: 'S6', scope: 'Reports', key: 'Alt+D', action: 'Remove the period column' }),
  ROW(5, 'Auto-repeat columns Alt+N', 'Auto-repeat columns', 'Alt+N', 'bound', { by: 'S6', scope: 'Reports', key: 'Alt+N', action: 'Month-on-month columns' }),
  ROW(5, 'Filter Ctrl+F', 'Filter', 'Ctrl+F', 'bound', { by: 'S6', scope: 'Reports', key: 'Ctrl+F', action: 'Filter the report (master §3)',
    note: "TallyPrime 3.0 and later; 2.1 and earlier used Alt+F12. Ctrl+F is also the browser's Find: a report keeps it." }),
  ROW(5, 'Filter details Ctrl+Alt+F', 'Filter details', 'Ctrl+Alt+F', 'none', NO('Not in this build.')),
  ROW(5, 'Balances from filtered vouchers Ctrl+F then F7', 'Balances from the filtered vouchers', 'Ctrl+F, then F7', 'none', NO('Not in this build.')),
  ROW(5, 'Basis of values Ctrl+B', 'Basis of values', 'Ctrl+B', 'none', NO('Not in this build.')),
  ROW(5, 'Change view Ctrl+H', 'Change view', 'Ctrl+H', 'bound', { by: 'S6', scope: 'Reports', key: 'Ctrl+H', action: 'Another layout of the same report (Balance Sheet: horizontal or Schedule III)' }),
  ROW(5, 'Exceptions Ctrl+J', 'Exceptions', 'Ctrl+J', 'none', NO("Not in this build. General Accounting's Exceptions report (tax-audit limits) is a report of its own, under Display More Reports.")),
  ROW(5, 'Include post-dated (ledger vouchers) Alt+F8', 'Include post-dated vouchers', 'Alt+F8', 'none', NO('Not in this build.')),
  ROW(5, 'Edit profile Alt+I', 'Edit the profile', 'Alt+I', 'none', NO('Not in this build.')),
  ROW(5, 'Open portal from profile Alt+V', 'Open the portal from the profile', 'Alt+V', 'none', NO('General Accounting opens no outside site.')),

  // ── 6. GST reports (Compliance, S3): returns are prepared as files and recorded as filed; nothing is filed from here (W3)
  ROW(6, 'Nature view ↔ Return view F5', 'Nature view or return view', 'F5', 'none', NO('Returns are shown by the return’s own tables.')),
  ROW(6, 'Validate party GSTIN F6', 'Validate the party GSTIN', 'F6', 'bound', { by: 'S3', scope: 'GST returns', key: 'F6', action: "Check every party's GSTIN (shape and check digit)" }),
  ROW(6, 'Validate HSN/SAC F7', 'Validate HSN/SAC', 'F7', 'bound', { by: 'S3', scope: 'GST returns', key: 'F7', action: 'Check the HSN/SAC codes' }),
  ROW(6, 'Update HSN/SAC (voucher register) Ctrl+V', 'Update HSN/SAC in the voucher register', 'Ctrl+V', 'none', NO('A posted voucher is never changed; correct a draft, or reverse and re-enter.')),
  ROW(6, 'HSN/SAC voucher-wise or master-wise F8', 'HSN/SAC voucher-wise or master-wise', 'F8', 'none', NO('Not in this build.')),
  ROW(6, 'Mark GSTR-1/3B filed F10', 'Mark GSTR-1 / 3B as filed', 'F10', 'bound', { by: 'S3', scope: 'GST returns', key: 'F10', action: 'Record as filed (ARN, date): shown as recorded by you, never as confirmed' }),
  ROW(6, 'Undo filed Alt+F10', 'Undo filed', 'Alt+F10', 'none', NO('Not in this build.')),
  ROW(6, 'Stat adjustment Alt+J', 'Statutory adjustment', 'Alt+J', 'none', NO('Not in this build.')),
  ROW(6, 'Open GST portal Alt+V', 'Open the GST portal', 'Alt+V', 'none', NO('General Accounting opens no outside site.')),
  ROW(6, 'Update ARN manually Alt+A', 'Update the ARN by hand', 'Alt+A', 'bound', { by: 'S3', scope: 'GST returns', key: 'Alt+A', action: 'Record the ARN of a return filed on the portal' }),
  ROW(6, 'Upload: include/exclude uploaded F8', 'Upload: include or exclude what is uploaded', 'F8', 'none', NO('Uploading to the portal needs a GST provider (W3).')),
  ROW(6, 'reset delete request Alt+Q', 'Reset a delete request', 'Alt+Q', 'none', NO('Uploading to the portal needs a GST provider (W3).')),
  ROW(6, 'Send online S', 'Send online', 'S', 'none', NO('Sending to the portal needs a GST provider (W3).')),
  ROW(6, 'Export offline X', 'Export the offline file', 'X', 'bound', { by: 'S3', scope: 'GST returns', key: 'X', action: "The portal's offline file (GSTR-1: B2B, B2CL, B2CS, CDNR, HSN, documents)" }),
  ROW(6, 'File GSTR-1 S', 'File GSTR-1', 'S', 'none', NO('Filing needs a GST provider (W3); returns are filed on the portal.')),
  ROW(6, 'GSTR-3B ITC breakup F8', 'GSTR-3B ITC breakup', 'F8', 'bound', { by: 'S3', scope: 'GSTR-3B', key: 'F8', action: 'The input credit breakup of the 3B working' }),
  ROW(6, '2A/2B copy doc no. and date Alt+W', '2A/2B: copy the document number and date', 'Alt+W', 'none', NO('Not in this build.')),
  ROW(6, '2A/2B set GST status Alt+S', '2A/2B: set the GST status', 'Alt+S', 'bound', { by: 'S3', scope: 'GSTR-2B match', key: 'Alt+S', action: 'Set the match status of a 2B line' }),
  ROW(6, '2A/2B party details from portal Alt+R', '2A/2B: party details from the portal', 'Alt+R', 'none', NO('Needs a GST provider (W3).')),
  ROW(6, 'Track activities return-wise ↔ period-wise F5', 'Track activities by return or by period', 'F5', 'none', NO('Not in this build.')),
  ROW(6, 'Return effective date Alt+L', 'Return effective date', 'Alt+L', 'none', NO('Not in this build.')),
  ROW(6, 'Statutory payment details (challan recon) Alt+S', 'Statutory payment details (challan reconciliation)', 'Alt+S', 'bound', { by: 'S3', scope: 'TDS challans', key: 'Alt+S', action: 'Map the challan to the deductions it paid' }),
  ROW(6, 'Import GSTIN from Excel Alt+L', 'Import GSTINs from Excel', 'Alt+L', 'none', NO('Parties with GSTINs come in through Migration (Excel masters).')),
  ROW(6, 'Fetch details by GSTIN Alt+L', 'Fetch details by GSTIN', 'Alt+L', 'none', NO('Needs a GST provider (W3).')),
  ROW(6, 'Update fetched party details F9', 'Update the fetched party details', 'F9', 'none', NO('Needs a GST provider (W3).')),
  ROW(6, 'All ledgers ↔ exceptions only F8', 'All ledgers or exceptions only', 'F8', 'none', NO('Not in this build.')),

  // ── 7. IMS (S3: actions recorded locally; the portal's own action needs a GST provider, W3)
  ROW(7, 'Default view F6', 'IMS default view', 'F6', 'none', NO('One IMS view in this build.')),
  ROW(7, 'Reconciliation view F7', 'IMS reconciliation view', 'F7', 'none', NO('One IMS view in this build.')),
  ROW(7, 'Action view F8', 'IMS action view', 'F8', 'none', NO('One IMS view in this build.')),
  ROW(7, 'Books view F9', 'IMS books view', 'F9', 'none', NO('One IMS view in this build.')),
  ROW(7, 'Set IMS action status F10', 'Set the IMS action status', 'F10', 'bound', { by: 'S3', scope: 'IMS', key: 'F10', action: 'Accept, reject or keep pending (recorded here; the portal action is W3)' }),
  ROW(7, 'Vouchers only in books Alt+Q', 'Vouchers only in the books', 'Alt+Q', 'none', NO('Not in this build.')),

  // ── 8. e-Invoice & e-Way Bill (S3: files for the portals' bulk tools; live IRN and e-way bills are W3)
  ROW(8, 'Send S', 'Send', 'S', 'none', NO('Sending to the IRP or the e-way bill portal needs a provider (W3).')),
  ROW(8, 'Export offline X', 'Export offline', 'X', 'bound', { by: 'S3', scope: 'e-Invoice & e-Way Bill', key: 'X', action: "The JSON for the portal's bulk tool" }),
  ROW(8, 'Cancel together with the voucher I', 'Cancel together with the voucher', 'I', 'none', NO('Cancelling an IRN or an e-way bill is done on the portal (W3 through a provider).')),

  // ── 9. Cheques (S5)
  ROW(9, 'Alter bank ledger/enable cheque printing Alt+B', 'Alter the bank ledger; enable cheque printing', 'Alt+B', 'bound', { by: 'S5', scope: 'Bank accounts', key: 'Alt+B', action: "The bank account's details: IFSC, cheque books, printing" }),
  ROW(9, 'Include printed cheques F8', 'Include printed cheques', 'F8', 'none', NO('Not in this build.')),
  ROW(9, 'Alter cheque book Alt+B', 'Alter the cheque book', 'Alt+B', 'bound', { by: 'S5', scope: 'Cheque register', key: 'Alt+B', action: 'The cheque book ranges' }),
  ROW(9, 'Reconcile cheques Alt+R', 'Reconcile cheques', 'Alt+R', 'none', NO('Cheques clear through bank reconciliation (Banking).')),
  ROW(9, 'Alter cheque status Alt+S', 'Alter the cheque status', 'Alt+S', 'bound', { by: 'S5', scope: 'Cheque register', key: 'Alt+S', action: 'Issued, cleared, cancelled or post-dated' }),
  ROW(9, 'Post-dated cheque while recording payment Ctrl+T', 'Post-dated cheque while recording a payment', 'Ctrl+T', 'reserved', { by: 'S5', scope: 'Cheque', key: null, action: 'A post-dated cheque is recorded in Banking › Cheques, Ctrl+Alt+P on the cheque',
    note: 'Ctrl+T opens a browser tab and the page has no say. The payment itself is entered when the cheque is due.' }),

  // ── 10. Connected banking (W3)
  ROW(10, 'New/reconnect F6', 'New or reconnect', 'F6', 'none', NO(W3_BANK)),
  ROW(10, 'Manage connection F7', 'Manage the connection', 'F7', 'none', NO(W3_BANK)),
  ROW(10, 'Approve user access F8', 'Approve user access', 'F8', 'none', NO(W3_BANK)),
  ROW(10, 'Disable user access Alt+F8', 'Disable user access', 'Alt+F8', 'none', NO(W3_BANK)),
  ROW(10, 'Manage online payments F9', 'Manage online payments', 'F9', 'none', NO(W3_BANK)),
  ROW(10, 'Transaction limits Alt+L', 'Transaction limits', 'Alt+L', 'none', NO(W3_BANK)),
  ROW(10, 'Refresh status F10 (Bank Connections) / S (Connect to Bank)', 'Refresh the status', 'F10 / S', 'none', NO(W3_BANK)),
  ROW(10, 'Connect/disconnect C/D', 'Connect or disconnect', 'C / D', 'none', NO(W3_BANK)),
  ROW(10, 'Approve access A', 'Approve access', 'A', 'none', NO(W3_BANK)),
  ROW(10, 'Get balance B', 'Get the balance', 'B', 'none', NO(W3_BANK)),
  ROW(10, 'Set statement period Alt+S', 'Set the statement period', 'Alt+S', 'none', NO(W3_BANK)),
  ROW(10, 'Get statement S', 'Get the statement', 'S', 'none', NO(W3_BANK)),
  ROW(10, 'Delete statement request Alt+R', 'Delete a statement request', 'Alt+R', 'none', NO(W3_BANK)),
  ROW(10, 'Send payments online S', 'Send payments online', 'S', 'none', NO(W3_BANK)),

  // ── 11. Bank reconciliation (S5)
  ROW(11, 'Set opening BRS Alt+H', 'Set the opening BRS', 'Alt+H', 'none', NO('Not in this build.')),
  ROW(11, 'Reconciliation beginning date Alt+R', 'Reconciliation beginning date', 'Alt+R', 'none', NO('Not in this build.')),
  ROW(11, 'Update opening BRS Alt+L', 'Update the opening BRS', 'Alt+L', 'none', NO('Not in this build.')),
  ROW(11, 'Change bank ledger F4', 'Change the bank ledger', 'F4', 'bound', { by: 'S5', scope: 'Bank reconciliation', key: 'F4', action: 'Another bank account' }),
  ROW(11, 'Import statement (preview) I', 'Import a statement (preview)', 'I', 'bound', { by: 'S5', scope: 'Bank reconciliation', key: 'I', action: 'Import a statement: CSV or Excel, columns mapped, duplicates refused' }),
  ROW(11, 'Reconciliation summary S', 'Reconciliation summary', 'S', 'bound', { by: 'S5', scope: 'Bank reconciliation', key: 'S', action: 'The BRS: statement against books, uncleared items, difference' }),
  ROW(11, 'Reconcile/modify matches F8', 'Reconcile or change matches', 'F8', 'bound', { by: 'S5', scope: 'Bank reconciliation', key: 'F8', action: 'Confirm the suggested matches' }),
  ROW(11, 'Potential matches/configure Alt+S', 'Potential matches; configure', 'Alt+S', 'bound', { by: 'S5', scope: 'Bank reconciliation', key: 'Alt+S', action: 'Suggestions: same amount, date within 3 days, reference words' }),
  ROW(11, 'Add to partial matches; set status F9', 'Add to partial matches; set the status', 'F9', 'none', NO('Not in this build.')),
  ROW(11, 'Remove from linked F10', 'Remove from the linked', 'F10', 'none', NO('Alt+F8 undoes a match.')),
  ROW(11, 'Unlink Alt+F8', 'Unlink', 'Alt+F8', 'bound', { by: 'S5', scope: 'Bank reconciliation', key: 'Alt+F8', action: 'Undo the match' }),
  ROW(11, 'Reconcile manually Alt+R', 'Reconcile by hand', 'Alt+R', 'bound', { by: 'S5', scope: 'Bank reconciliation', key: 'Alt+R', action: 'Match a statement line to a voucher by hand' }),
  ROW(11, 'View reconciled F5', 'View the reconciled', 'F5', 'bound', { by: 'S5', scope: 'Bank reconciliation', key: 'F5', action: 'Show the matched lines' }),
  ROW(11, 'Imported data monthly F6', 'Imported data, monthly', 'F6', 'none', NO('Not in this build.')),
  ROW(11, 'quarterly Alt+F6', 'Imported data, quarterly', 'Alt+F6', 'none', NO('Not in this build.')),
  ROW(11, 'Create vouchers from bank entries F7', 'Create vouchers from bank entries', 'F7', 'bound', { by: 'S5', scope: 'Bank reconciliation', key: 'F7', action: 'A draft voucher from an unmatched line (charges, interest)' }),
  ROW(11, 'One consolidated voucher from many entries Alt+F7', 'One voucher from many entries', 'Alt+F7', 'bound', { by: 'S5', scope: 'Bank reconciliation', key: 'Alt+F7', action: 'One voucher for the statement lines picked' }),
  ROW(11, 'Mark created voucher as regular R', 'Mark a created voucher as regular', 'R', 'none', NO('A voucher made from a bank line is an ordinary draft already.')),

  // ── 12. e-Payments (S5: the bank's bulk-payment file; online payment is W3)
  ROW(12, 'Send E', 'Send', 'E', 'none', NO(W3_BANK)),
  ROW(12, 'Export instructions X', 'Export the instructions', 'X', 'bound', { by: 'S5', scope: 'e-Payments', key: 'X', action: "The bank's bulk-payment file" }),
  ROW(12, 'Copy master info Alt+S', 'Copy the master information', 'Alt+S', 'none', NO('Not in this build.')),
  ROW(12, 'Accept as is Alt+J', 'Accept as is', 'Alt+J', 'none', NO('Not in this build.')),
  ROW(12, 'Reset status F8', 'Reset the status', 'F8', 'none', NO('Not in this build.')),
  ROW(12, 'Set status F9', 'Set the status', 'F9', 'none', NO('Not in this build.')),
  ROW(12, 'Get online status F10', 'Get the online status', 'F10', 'none', NO(W3_BANK)),
  ROW(12, 'Update e-mail on payment advice Alt+W', 'Update the e-mail on the payment advice', 'Alt+W', 'none', NO(MAILER)),

  // ── 13. AI document import (the Inbox, S7b: local reading of the document; AI extraction is W3)
  ROW(13, 'Autofill voucher from document Ctrl+F', 'Autofill a voucher from a document', 'Ctrl+F', 'bound', { by: 'S7b', scope: 'Document review', key: 'Ctrl+F', action: 'Read the document into suggested fields (local OCR), each with its source' }),
  ROW(13, 'Save vouchers (review) F10', 'Save the reviewed vouchers', 'F10', 'bound', { by: 'S7b', scope: 'Document review', key: 'F10', action: 'Make the reviewed draft (the Inbox never posts)' }),
  ROW(13, 'View imported file Alt+I', 'View the imported file', 'Alt+I', 'bound', { by: 'S7b', scope: 'Document review', key: 'Alt+I', action: 'Open the document' }),
  ROW(13, 'Refresh file status F7', 'Refresh the file status', 'F7', 'bound', { by: 'S7b', scope: 'Inbox', key: 'F7', action: 'Read the documents not yet read (local OCR)',
    note: 'On one document (its review), F7 reads it again.' }),
  ROW(13, 'Potential duplicates Ctrl+S', 'Potential duplicates', 'Ctrl+S', 'bound', { by: 'S7b', scope: 'Document review', key: 'Ctrl+S', action: 'Show the likely duplicates (same file; same GSTIN and number; same amount, date and party)' }),
  ROW(13, 'Configure duplicates Alt+S', 'Configure duplicates', 'Alt+S', 'none', NO('Not in this build.')),
  ROW(13, 'Update mapping F6', 'Update the mapping', 'F6', 'none', NO('Not in this build.')),
  ROW(13, 'Set ledger F8', 'Set the ledger', 'F8', 'bound', { by: 'S7b', scope: 'Document review', key: 'F8', action: 'Pick the ledger for the draft' }),
  ROW(13, 'Set dates F9', 'Set the dates', 'F9', 'bound', { by: 'S7b', scope: 'Document review', key: 'F9', action: 'Set the voucher date' }),

  // ── 14. Dashboard (the Overview, S6)
  ROW(14, 'Move down/up Ctrl+Down/Ctrl+Up', 'Move a tile down or up', 'Ctrl+Down / Ctrl+Up', 'bound', { by: 'S6', scope: 'Overview', key: 'Ctrl+Down', also: ['Ctrl+Up'], action: 'Move the tile that has the focus down or up' }),
  ROW(14, 'Add tile Alt+A', 'Add a tile', 'Alt+A', 'bound', { by: 'S6', scope: 'Overview', key: 'Alt+A', action: 'Add a tile' }),
  ROW(14, 'Remove tile Alt+D', 'Remove a tile', 'Alt+D', 'bound', { by: 'S6', scope: 'Overview', key: 'Alt+D', action: 'Remove the tile' }),
  ROW(14, 'Expand tile Alt+V', 'Expand a tile', 'Alt+V', 'none', NO('Not in this build; a tile opens its report.')),
  ROW(14, 'Configure tile Alt+C', 'Configure a tile', 'Alt+C', 'none', NO('Not in this build: each tile shows its own figure. Alt+A adds a tile and Alt+D removes one.')),
  ROW(14, 'Change company F3', 'Change company', 'F3', 'bound', { ...SHELL, key: 'F3', action: 'Switch book', run: 'switchBook' }),

  // ── 15. Notifications (the ERP's bell)
  ROW(15, 'Dismiss Alt+D', 'Dismiss', 'Alt+D', 'none', NO("The ERP's bell marks a notification read when it is opened.")),
  ROW(15, 'Remove line Ctrl+R', 'Remove a line', 'Ctrl+R', 'none', NO("The ERP's bell keeps its own list.")),
  ROW(15, 'Restore line Ctrl+U', 'Restore a line', 'Ctrl+U', 'none', NO("The ERP's bell keeps its own list.")),

  // ── 16. Backup (S6's export; the database itself is backed up by its host; restore is W2)
  ROW(16, 'Instant backup F6', 'Instant backup', 'F6', 'bound', { by: 'S6', scope: 'Data export', key: 'F6', action: 'Export the whole book now (every General Accounting record, downloaded)' }),
  ROW(16, 'Refresh schedule F7', 'Refresh the schedule', 'F7', 'none', NO('No backup schedule: the database is backed up by its host.')),
  ROW(16, 'Add schedule Alt+A', 'Add a schedule', 'Alt+A', 'none', NO('No backup schedule: the database is backed up by its host.')),
  ROW(16, 'Extend cloud storage F6', 'Extend the cloud storage', 'F6', 'none', NO('Not in General Accounting.')),
  ROW(16, 'Manage user rights F7', 'Manage user rights', 'F7', 'none', NO('Who may export is set on each grant (Setup › Access).')),
  ROW(16, 'Refresh storage Alt+F6', 'Refresh the storage', 'Alt+F6', 'none', NO('Not in General Accounting.')),
  ROW(16, 'Resend recovery key F8', 'Resend the recovery key', 'F8', 'none', NO('Not in General Accounting.')),
  ROW(16, 'Download a backup F9', 'Download a backup', 'F9', 'none', NO('The export downloads at once (F6).')),
  ROW(16, 'Download all Alt+F9', 'Download all', 'Alt+F9', 'none', NO('The export downloads at once (F6).')),

  // ── 17. E-mail (W3)
  ROW(17, 'Login via browser L', 'Log in through the browser', 'L', 'none', NO(MAILER)),
  ROW(17, 'App password Ctrl+P', 'App password', 'Ctrl+P', 'none', NO(MAILER)),
  ROW(17, 'Configure F9', 'Configure', 'F9', 'none', NO(MAILER)),
  ROW(17, 'File format F8', 'File format', 'F8', 'none', NO(MAILER)),
  ROW(17, 'Reset login E', 'Reset the login', 'E', 'none', NO(MAILER)),
  ROW(17, 'Verify and send S', 'Verify and send', 'S', 'none', NO(MAILER)),
  ROW(17, 'Message template Alt+S', 'Message template', 'Alt+S', 'none', NO(MAILER)),

  // ── 18. Invoice templates (W2)
  ROW(18, 'Change template Ctrl+H', 'Change the template', 'Ctrl+H', 'none', NO(TEMPLATES)),
  ROW(18, 'Print without colour Alt+R', 'Print without colour', 'Alt+R', 'none', NO("The browser's print dialog prints in black and white.")),
  ROW(18, 'Classic format Alt+T', 'Classic format', 'Alt+T', 'none', NO(TEMPLATES)),
  ROW(18, 'List of templates F2', 'List of templates', 'F2', 'none', NO(TEMPLATES)),
  ROW(18, 'Add/remove fields F4', 'Add or remove fields', 'F4', 'none', NO(TEMPLATES)),
  ROW(18, 'Watermark F5', 'Watermark', 'F5', 'none', NO(TEMPLATES)),
  ROW(18, 'Header image F6', 'Header image', 'F6', 'none', NO(TEMPLATES)),
  ROW(18, 'Footer image Alt+F6', 'Footer image', 'Alt+F6', 'none', NO(TEMPLATES)),
  ROW(18, 'Custom fields F7', 'Custom fields', 'F7', 'none', NO(TEMPLATES)),
  ROW(18, 'Font & colour F8', 'Font and colour', 'F8', 'none', NO(TEMPLATES)),
  ROW(18, 'Field properties F9', 'Field properties', 'F9', 'none', NO(TEMPLATES)),
  ROW(18, 'Print settings F10', 'Print settings', 'F10', 'none', NO("The browser's print dialog has the page settings.")),
  ROW(18, 'Save template Ctrl+L', 'Save the template', 'Ctrl+L', 'none', NO(TEMPLATES)),
  ROW(18, 'Set as default Alt+L', 'Set as default', 'Alt+L', 'none', NO(TEMPLATES)),
  ROW(18, 'Copy settings from Classic Alt+S', 'Copy the settings from Classic', 'Alt+S', 'none', NO(TEMPLATES)),

  // ── 19. Import data
  ROW(19, 'Export sample Excel files Alt+L', 'Export the sample Excel files', 'Alt+L', 'bound', { by: 'S7b', scope: 'Migration', key: 'Alt+L', action: 'Download the spreadsheet templates (masters, vouchers)' }),

  // ── 20. Currency symbols: the books are in rupees and amounts carry no typed symbol
  ROW(20, '₹ Ctrl+4 (also Alt+4)', '₹', 'Ctrl+4 (also Alt+4)', 'none', NO('Amounts are in rupees and need no symbol. The English (India) keyboard of Windows types ₹ with AltGr+4.')),
  ROW(20, 'UAE Dirham Ctrl+Shift+6', 'UAE Dirham', 'Ctrl+Shift+6', 'none', NO('The books are in rupees; other currencies are W2.')),
  ROW(20, 'Saudi Riyal Ctrl+Shift+7', 'Saudi Riyal', 'Ctrl+Shift+7', 'none', NO('The books are in rupees; other currencies are W2.')),
  ROW(20, '£ Alt+0163', '£', 'Alt+0163', 'none', NO("The books are in rupees. Windows' Alt codes still type the sign in any text field.")),
  ROW(20, '€ Alt+0128', '€', 'Alt+0128', 'none', NO("The books are in rupees. Windows' Alt codes still type the sign in any text field.")),
  ROW(20, '¥ Alt+0165', '¥', 'Alt+0165', 'none', NO("The books are in rupees. Windows' Alt codes still type the sign in any text field.")),

  // ── 21. B2B invoice-exchange plug-in (W3)
  ROW(21, 'Register F6', 'Register', 'F6', 'none', NO(B2B)),
  ROW(21, 'Users and B2B IDs/invite F7', 'Users and B2B IDs; invite', 'F7', 'none', NO(B2B)),
  ROW(21, 'Revoke user Alt+F8', 'Revoke a user', 'Alt+F8', 'none', NO(B2B)),
  ROW(21, 'Activate F9', 'Activate', 'F9', 'none', NO(B2B)),
  ROW(21, 'Deactivate Alt+F9', 'Deactivate', 'Alt+F9', 'none', NO(B2B)),
  ROW(21, 'Search B2B ID Alt+L', 'Search a B2B ID', 'Alt+L', 'none', NO(B2B)),
  ROW(21, 'Update B2B ID F9', 'Update a B2B ID', 'F9', 'none', NO(B2B)),
  ROW(21, 'Set invoice status Alt+S', 'Set the invoice status', 'Alt+S', 'none', NO(B2B)),
  ROW(21, 'Mark rejected resolved Alt+R', 'Mark a rejection resolved', 'Alt+R', 'none', NO(B2B)),
  ROW(21, 'Receipt voucher F6', 'Receipt voucher', 'F6', 'none', NO(`${B2B} A receipt is F6 everywhere else.`)),
  ROW(21, 'Acknowledge payment Alt+F6', 'Acknowledge a payment', 'Alt+F6', 'none', NO(B2B)),
  ROW(21, 'Invoice ↔ payment view F10', 'Invoice or payment view', 'F10', 'none', NO(B2B)),
  ROW(21, 'Voucher against supplier invoices F7', 'Voucher against supplier invoices', 'F7', 'none', NO(B2B)),
  ROW(21, 'Map items Alt+I', 'Map items', 'Alt+I', 'none', NO(B2B)),
  ROW(21, 'Payment voucher F5', 'Payment voucher', 'F5', 'none', NO(`${B2B} A payment is F5 everywhere else.`)),
  ROW(21, 'Send payment details Ctrl+F5', 'Send payment details', 'Ctrl+F5', 'none', NO(B2B)),
  ROW(21, 'Invoices to send F9', 'Invoices to send', 'F9', 'none', NO(B2B)),

  // ── 22. Lending services
  ROW(22, 'Login F3', 'Log in', 'F3', 'none', NO(LENDING)),
  ROW(22, 'Credit score F4', 'Credit score', 'F4', 'none', NO(LENDING)),
  ROW(22, 'Loan eligibility F5 (C)', 'Loan eligibility', 'F5 (C)', 'none', NO(LENDING)),
  ROW(22, 'EMI calculator F6', 'EMI calculator', 'F6', 'none', NO(LENDING)),
  ROW(22, 'Call back F10', 'Call back', 'F10', 'none', NO(LENDING)),
  ROW(22, 'Learn more Alt+V', 'Learn more', 'Alt+V', 'none', NO(LENDING)),
  ROW(22, 'Grievance Alt+R', 'Grievance', 'Alt+R', 'none', NO(LENDING)),
  ROW(22, 'Withdraw consent Alt+W', 'Withdraw consent', 'Alt+W', 'none', NO(LENDING)),
  ROW(22, 'New loan application L', 'New loan application', 'L', 'none', NO(LENDING)),
  ROW(22, 'Credit report Alt+B', 'Credit report', 'Alt+B', 'none', NO(LENDING)),
  ROW(22, 'Upload books Alt+U', 'Upload the books', 'Alt+U', 'none', NO(LENDING)),
  ROW(22, 'Application steps F5–F9', 'Application steps', 'F5–F9', 'none', NO(LENDING)),
  ROW(22, 'Credit report tools F5–F8', 'Credit report tools', 'F5–F8', 'none', NO(LENDING)),
]);

// ── General Accounting's own keys: the features Tally does not have ─────────────────────────────────────────────────
export const GA_EXTRA_KEYS = Object.freeze([
  Object.freeze({ key: '?', action: 'The shortcut sheet (outside a text field)', run: 'sheet', ...SHELL }),
  Object.freeze({ key: 'Ctrl+Alt+G', action: 'The Gateway', to: '', ...SHELL }),
  Object.freeze({ key: 'Ctrl+Alt+S', action: 'The Attention strip: what needs me', run: 'attention', ...SHELL }),
  Object.freeze({ key: 'Ctrl+Alt+A', action: 'The approval queue: entries waiting for an approver', to: 'vouchers?tab=approvals', ...SHELL }),
  Object.freeze({ key: 'Ctrl+Alt+M', action: 'My work: tasks, approvals, sent-back drafts, my compliance items', to: 'my-work', ...SHELL }),
  Object.freeze({ key: 'Ctrl+Alt+D', action: 'The document inbox: bills and receipts to read into drafts', to: 'inbox', ...SHELL }),
  Object.freeze({ key: 'Ctrl+Alt+L', action: 'The compliance calendar: returns and payments falling due', to: 'compliance', ...SHELL }),
  Object.freeze({ key: 'Ctrl+Alt+O', action: 'The Overview dashboard', to: 'overview', ...SHELL }),
]);

// ── The screens' own keys ────────────────────────────────────────────────────────────────────────────────────────────
// What a screen of General Accounting binds, with useGaHotkeys under `scope`, for a feature of its own that Anik's Tally list has no row
// for. `by` is the slice whose screen it is. A key here may be one Tally uses elsewhere: it is that screen's alone, and while the screen
// is open the shortcut sheet's "This screen" shows the very same binding live. The sheet lists these after the Tally keys.
const SCREEN = (by, scope, key, action) => Object.freeze({ by, scope, key, action });
export const GA_SCREEN_KEYS = Object.freeze([
  // S11: GA's own invoicing (design 2026-11-21 own invoicing)
  SCREEN('S11', 'Numbering', 'Alt+T', 'Switch from Tally: the date and the three series, together'),
  SCREEN('S11', 'Switch from Tally', 'Ctrl+S', 'Make the switch'),
  SCREEN('S11', 'Invoice, bill, receipt and payment forms', 'F4', "From orders: the customer's open order lines, ticked and added to a sales invoice"),
  SCREEN('S11', 'Item picker', 'Alt+A', "Every item, not only the party's (and back)"),
  SCREEN('S11', 'Address picker', 'Alt+C', 'A new address for the party, on the spot'),
  SCREEN('S11', 'Sales orders', 'Alt+C', 'A new sales order'),
  SCREEN('S11', 'Sales order', 'Ctrl+A', 'Save the order'),
  SCREEN('S11', 'Sales order', 'Alt+X', 'Close short: a line, or the whole order, with a reason'),
  SCREEN('S11', 'Sales order', 'Alt+N', 'Add a line'),
  // S1: the voucher form
  SCREEN('S1', 'Voucher entry and forms', 'Ctrl+F10', 'Make it a memorandum voucher: kept, never in the books until converted'),
  // S5: banking
  SCREEN('S5', 'Bank reconciliation', 'Ctrl+Alt+I', 'Set a statement line aside: it is no entry of ours'),
  SCREEN('S5', 'Bank reconciliation', 'Ctrl+Alt+H', 'The statements imported for this account'),
  SCREEN('S5', 'Bank accounts', 'Alt+N', 'Count the cash: a float, note by note'),
  SCREEN('S5', 'Cheque books', 'Alt+X', 'Cancel a spoilt cheque leaf'),
  SCREEN('S5', 'Reconciliation summary', 'Ctrl+P', 'Print the BRS'),
  // S6: reports
  SCREEN('S6', 'Reports', 'Ctrl+O', 'The related reports and records'),
  SCREEN('S6', 'Reports', 'Esc', 'Back up the drill path'),
  // S7a: a record's panel and drawer, My work
  SCREEN('S7a', 'Record panel', 'Alt+M', 'Share this record'),
  SCREEN('S7a', 'Record panel', 'Esc', 'Close the share menu'),
  SCREEN('S7a', 'Record', 'Esc', 'Close the record'),
  SCREEN('S7a', 'Record', 'Alt+Q', "The record's history"),
  SCREEN('S7a', 'Record', 'Alt+M', 'Share the record'),
  SCREEN('S7a', 'Record', 'Ctrl+M', 'E-mail a link to the record'),
  SCREEN('S7a', 'Record', 'Ctrl+Alt+W', 'WhatsApp a link to the record'),
  SCREEN('S7a', 'My work', 'Alt+N', 'Give someone a task'),
  SCREEN('S7a', 'My work', 'Alt+W', 'What is waiting for me'),
  SCREEN('S7a', 'My work', 'Alt+T', 'The comment threads'),
  SCREEN('S7a', 'My work', 'Alt+D', 'The documents'),
  SCREEN('S7a', 'My work', 'Alt+I', 'The tasks I gave'),
  // S7b: the inbox and migration
  SCREEN('S7b', 'Inbox', 'Alt+N', 'Upload documents: PDFs and pictures'),
  SCREEN('S7b', 'Document review', 'Alt+X', 'Reject the document, or bring it back'),
  SCREEN('S7b', 'Migration', 'Alt+T', 'Import a Tally file'),
  SCREEN('S7b', 'Migration', 'Alt+S', 'Import a spreadsheet'),
  SCREEN('S7b', 'Migration', 'Alt+M', 'The saved mappings'),
  SCREEN('S7b', 'Migration import', 'Ctrl+E', 'The error report'),
  SCREEN('S7b', 'Migration import', 'Alt+D', 'Discard the import'),
  // Migration › Items, the checking screen (design 2026-11-27 §8.5): its choices and tabs are Alt keys, so every letter and figure typed
  // from the list goes to the search box (a search for "cefix" or "amoxy" must never change a choice first)
  SCREEN('S7b', 'Migration items', 'Alt+A', 'Add the item, or the party, to the ERP (the additions list)'),
  SCREEN('S7b', 'Migration items', 'Alt+L', 'Its lines as ledger lines: a service, or a party never in the ERP'),
  SCREEN('S7b', 'Migration items', 'Alt+U', 'Leave the party unlinked'),
  SCREEN('S7b', 'Migration items', 'Alt+C', 'Check the choice as it stands'),
  SCREEN('S7b', 'Migration items', 'Ctrl+Enter', 'Confirm every confident match'),
  SCREEN('S7b', 'Migration items', 'Alt+1', 'The items'),
  SCREEN('S7b', 'Migration items', 'Alt+2', 'The parties'),
  SCREEN('S7b', 'Migration items', 'Alt+3', 'The additions list'),
  // S10: fixed assets
  SCREEN('S10', 'Fixed assets', 'Alt+C', 'Register an asset'),
  SCREEN('S10', 'Asset categories', 'Alt+C', 'A new category'),
  SCREEN('S10', 'Income-tax depreciation', 'Alt+C', "Set a block's opening"),
  SCREEN('S10', 'Fixed asset', 'Alt+T', 'Move the asset: a dated transfer'),
  SCREEN('S10', 'Fixed asset', 'Alt+S', 'Sell or discard the asset'),
  SCREEN('S10', 'Fixed asset', 'Alt+D', 'Delete the asset (one with no history)'),
  SCREEN('S10', 'Fixed asset', 'Ctrl+O', 'The related records'),
  SCREEN('S10', 'Depreciation run', 'Alt+R', 'Run depreciation for the period'),
]);

// ── What the shell installs ─────────────────────────────────────────────────────────────────────────────────────────
// The shell's live bindings, one per key: every row the shell binds (bound or erp, and a reserved row's alternative when the shell
// binds it), then General Accounting's own keys. Each is { key, label, run, to, erp, row }. A key named by two rows (F3 in the
// Global and Dashboard sections, Esc for Esc and for Ctrl+Q's alternative) is installed once: both rows must say the same thing,
// which a test holds.
export function gaShellBindings() {
  const out = [];
  const seen = new Map();
  const add = (key, entry) => {
    const name = gaNormKey(key);
    if (!name) return;
    if (seen.has(name)) return;
    seen.set(name, entry);
    out.push({ ...entry, key: name });
  };
  for (const row of GA_KEY_ROWS) {
    // The shell's global keys only: the Gateway's and the menus' own keys (section 3) are those screens' to bind.
    if (row.by !== 'shell' || row.scope !== GA_SHELL_SCOPE || !row.key || row.status === 'none') continue;
    add(row.key, { label: row.action, run: row.run ?? null, to: row.to ?? null, erp: row.status === 'erp' || gaIsErpTarget(row.to), row });
  }
  for (const extra of GA_EXTRA_KEYS) add(extra.key, { label: extra.action, run: extra.run ?? null, to: extra.to ?? null, erp: gaIsErpTarget(extra.to), row: extra });
  return out;
}

// Every key a row, an extra or a screen of its own binds, by scope: [{ scope, key, by, from }] (rows' `key` and `also`). For the tests
// and the sheet.
export function gaTableBindings() {
  const out = [];
  for (const row of GA_KEY_ROWS) {
    if (row.status === 'none' || !row.key) continue;
    for (const k of [row.key, ...(row.also ?? [])]) out.push({ scope: row.scope, key: gaNormKey(k), by: row.by, from: row });
  }
  for (const extra of GA_EXTRA_KEYS) out.push({ scope: extra.scope, key: gaNormKey(extra.key), by: extra.by, from: extra });
  for (const own of GA_SCREEN_KEYS) out.push({ scope: own.scope, key: gaNormKey(own.key), by: own.by, from: own });
  return out;
}

// Whether a key is one the browser keeps (keymatch.js), in the one spelling.
export const gaIsReservedKey = key => GA_BROWSER_RESERVED.includes(gaNormKey(key));

// The table's rows of a section, in order.
export const gaKeyRowsOf = section => GA_KEY_ROWS.filter(row => row.section === section);

// What the shortcut sheet says about keys the browser keeps, and about the installed app.
export const GA_BROWSER_NOTES = Object.freeze([
  'Chrome on Windows keeps Ctrl+N, Ctrl+T, Ctrl+W, Ctrl+F4, Ctrl+Shift+N/T/W/Q, Ctrl+Tab and Alt+F4 for itself and never gives them to a page; F11 (full screen) and F12 (developer tools) are not reliable either. Each of them has an alternative in the table: Shift+F4 for payroll, Shift+F11 for features, Esc to leave a screen.',
  'Every other Tally key works because General Accounting asks the browser to leave it alone while the page has the keyboard. If a key does nothing, click into the page first: the address bar or a browser menu may have the keyboard.',
  'On a Mac, Ctrl+letter keys are free (the system key is Cmd), function keys may need Fn, and Option plays the part of Alt.',
  'Installed app: Chrome can install the ERP as an app (the install icon in the address bar, or the menu › Cast, save and share › Install page as app). It then opens in its own window without tabs or an address bar. Ctrl+T, Ctrl+W and Ctrl+N stay the browser’s even there, so the alternatives above still apply. A managed kiosk set-up of the office PC may change what the browser keeps; this build does not depend on one.',
]);
