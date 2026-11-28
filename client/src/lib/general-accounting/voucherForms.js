// The raw loaders of the six receivable/payable voucher forms, keyed by file name. Voucher entry wraps them in gaLazy; the shell
// loads them ahead, once, as the module opens.
export const GA_VOUCHER_FORM_LOADERS = Object.fromEntries(Object.entries(
  import.meta.glob('../../components/general-accounting/arap/{Receipt,Payment,SalesInvoice,PurchaseBill,CreditNote,DebitNote}Form.jsx'))
  .map(([path, loader]) => [path.replace(/^.*\//, '').replace(/Form\.jsx$/, ''), loader]));
