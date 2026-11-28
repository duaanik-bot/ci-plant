# General Accounting — fictional sample files (local testing only)

Every name, GSTIN, PAN, number and amount here is invented and marked "(Demo)". GSTINs have valid shapes and check
characters so the validators accept them; they belong to no one.

- `demo-tally-masters.xml` — a Tally "All Masters" style export: one group, four party ledgers (GSTIN, PAN, state,
  bill-wise on, two with opening balances) and nine other ledgers.
- `demo-tally-daybook.xml` — a Tally Day Book style export: 2 sales, 1 purchase, 1 journal with TDS, 1 receipt (Agst Ref),
  1 payment (Agst Ref + Advance). Tally's sign: a debit is a negative AMOUNT with ISDEEMEDPOSITIVE Yes.
- `demo-tally-items-masters.xml` — the accounts masters behind the items samples: a customer group (FMCG), five party ledgers
  (two of one company, a PAN shared across two states), single CGST, SGST and IGST ledgers (Tally's style, one per head for both
  directions), sales, purchase, freight (with its own GST settings: 18%, SAC 996511), round-off and bank ledgers.
- `demo-tally-items-daybook.xml` — a Day Book with its dependent masters: 3 units, 4 stock groups (dated GST and HSN), 8 stock items
  (one unused) and the ledgers again, then 14 vouchers in FY 2026-27: 3 Sales Orders (one line pre-closed), 4 sales invoices (item
  lines, bill-to and ship-to that differ, dispatch-from, transport, IRN, an e-way bill, a round-off; one cancelled), 3 purchases (items
  with an alternate unit, an expense-only accounting invoice, one settling an advance), a value-only credit note, a debit note with a
  quantity, a receipt and a payment.
- `demo-bank-statement.csv` — five November 2026 lines for "Demo Bank Current A/c 1234" (withdrawal/deposit columns):
  two match the day book's receipt and payment, one matches a sales invoice receipt not yet entered, plus bank charges
  and interest to create vouchers from.
- `demo-purchase-invoice.pdf` — a text PDF of a vendor invoice (HSN 4810, IGST 18%) for the document inbox.
- `demo-gstins.txt` — the invented GSTINs used above.
