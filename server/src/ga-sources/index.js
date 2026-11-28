// General Accounting — the ERP sources, all of them (design 2026-11-20 §8.4; master §1 "one source of truth", §4 rows A, B42, B54).
//
// Each adapter is one module of this folder (common.js says the interface). This file lists them in the order the Integrations page
// shows them, finds one by its type, and says where an ERP document's own screen is, so every voucher posted from one links back to it
// (drill-through: master §8.8, the voucher drawer's "source ERP document").
//
// What the ERP keeps that does NOT post (master §1: order, delivery, receipt, rejection and stock vouchers are not duplicated in GA)
// is listed too, as GA_INT_ERP_ONLY, so the Sources tab can say plainly that those documents stay in their modules: they move no money
// and no value until an invoice, a bill, a GRN, a payment or a payroll run does.

import { gaSourceSalesInvoices } from './sales-invoices.js';
import { gaSourceCustomerReceipts } from './customer-receipts.js';
import { gaSourcePurchaseBills } from './purchase-bills.js';
import { gaSourceVendorPayments } from './vendor-payments.js';
import { gaSourceGrnReceipts } from './grn-receipts.js';
import { gaSourceFgReceipts, gaSourceStockConsumption, gaSourceStockWastage } from './stock-movements.js';
import { gaSourceAdvances, gaSourcePaymentBatches, gaSourcePayrollRuns } from './hr-payroll.js';

export const GA_INT_SOURCES = Object.freeze([
  gaSourceSalesInvoices, gaSourceCustomerReceipts,
  gaSourcePurchaseBills, gaSourceVendorPayments, gaSourceGrnReceipts,
  gaSourceStockConsumption, gaSourceStockWastage, gaSourceFgReceipts,
  gaSourcePayrollRuns, gaSourcePaymentBatches, gaSourceAdvances,
]);

export const GA_INT_SOURCE_TYPES = Object.freeze(GA_INT_SOURCES.map(s => s.type));

// The adapter of a source type, or null.
export const gaIntSourceOf = type => GA_INT_SOURCES.find(s => s.type === type) ?? null;

// The ERP's documents that stay in their modules, with the screen each lives on.
export const GA_INT_ERP_ONLY = Object.freeze([
  Object.freeze({ module: 'Sales', label: 'Sales orders', url: '/orders', why: 'An order moves no money: its invoice posts.' }),
  Object.freeze({ module: 'Sales', label: 'Delivery challans (dispatch)', url: '/dispatch-invoice?tab=register', why: 'A delivery is posted by its invoice.' }),
  Object.freeze({ module: 'Procurement', label: 'Purchase requisitions and orders', url: '/procurement', why: 'An order commits nothing in the books: its GRN and bill post.' }),
  Object.freeze({ module: 'Procurement', label: 'Quality checks and rejections', url: '/procurement', why: 'A rejected GRN is not posted (or, posted, becomes an exception to reverse).' }),
  Object.freeze({ module: 'Warehouse', label: 'Stock transfers and adjustments', url: '/inventory', why: 'Quantities only, until stock valuation (W2) values them.' }),
  Object.freeze({ module: 'Production', label: 'Job cards and floor scrap', url: '/production', why: "Floor scrap is inside the board issued to the job; production costing is W2." }),
  Object.freeze({ module: 'HR & Payroll', label: 'Attendance, pay setups and loans', url: '/hr', why: 'HR computes the pay; the finalised run, its payments and advances post.' }),
]);

// The ERP screen of a document, for a voucher's drill-through: the link's own (an adapter saw the document and named its screen), or
// one worked out from the type and id, or the module's screen. null for a type that is not an ERP source.
const GA_INT_FALLBACK_URL = Object.freeze({
  'sales.invoice': id => `/invoices/${id}`,
  'sales.receipt': () => '/dispatch-invoice?tab=invoices',
  'purchase.bill': () => '/accounts',
  'purchase.payment': () => '/accounts',
  'stock.grn': () => '/procurement',
  'stock.consumption': () => '/inventory',
  'stock.wastage': () => '/inventory',
  'production.fg_receipt': () => '/dispatch-invoice?tab=fg',
  'hr.run': () => '/hr?tab=payroll',
  'hr.payment_batch': () => '/hr?tab=payroll',
  'hr.advance': () => '/hr?tab=loans',
});
export function gaIntSourceUrl(type, id, known = null) {
  if (typeof known === 'string' && known.startsWith('/')) return known;
  const make = Object.prototype.hasOwnProperty.call(GA_INT_FALLBACK_URL, type) ? GA_INT_FALLBACK_URL[type] : null;
  return make ? make(id) : null;
}

// What a source's document is called in a sentence: "Sales invoice CI-INV-0012", "Payroll run Payroll 2026-10".
const GA_INT_DOC_WORD = Object.freeze({
  'sales.invoice': 'Sales invoice', 'sales.receipt': 'Customer receipt', 'purchase.bill': 'Purchase bill', 'purchase.payment': 'Vendor payment',
  'stock.grn': 'GRN', 'stock.consumption': 'Materials issued', 'stock.wastage': 'Wastage', 'production.fg_receipt': 'Finished goods',
  'hr.run': 'Payroll run', 'hr.payment_batch': 'Salary payment batch', 'hr.advance': 'Staff advance',
});
export function gaIntDocLabel(type, ref) {
  const word = Object.prototype.hasOwnProperty.call(GA_INT_DOC_WORD, type) ? GA_INT_DOC_WORD[type] : 'ERP document';
  return ref ? `${word} ${ref}` : word;
}
