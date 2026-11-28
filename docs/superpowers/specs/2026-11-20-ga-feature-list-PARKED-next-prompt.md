# PARKED — Anik's next prompt (arrived 2026-11-20 while the GA build was in flight)

Per CLAUDE.md "one prompt at a time — strict FIFO": parked, NOT merged into the build in flight. Take it as the next prompt
once the current build's handoff is done: check every item against what was built, then implement what is missing.

Anik's words: "kindly put in the below feature if missing"

1. Ledger master: PAN, GSTIN, state, GST registration type, credit period, credit limit, MSME/Udyam flag
2. Bank ledger details: account number, IFSC, cheque book ranges
3. Tax masters: GST rates with rate history, HSN/SAC codes, TDS sections and rates
4. Voucher numbering series per voucher type and financial year (prefix/suffix, restarts on 1 April, max 16 characters for GST)
5. Bill-wise references on party entries (New Ref, Against Ref, Advance, On Account)
6. GST worked out on sales and purchase vouchers (CGST+SGST or IGST from place of supply, reverse charge, exempt/nil, round-off)
7. TDS deducted on purchase and expense bills (section, threshold, lower-deduction certificate, higher rate without PAN)
8. Bills receivable and payable outstanding, by party and by bill
9. Ageing report with buckets the user can set
10. MSME payables report: due within 45 days and overdue (s.43B(h))
11. Balance Sheet, in horizontal and Schedule III format
12. Closing stock posted into the Balance Sheet and P&L
13. Cash book, bank book, and sales, purchase and journal registers
14. Bank reconciliation: import the statement, auto-match, BRS report
15. GSTR-1 export in the portal format (B2B, B2CL, B2CS, CDNR, HSN summary, documents issued)
16. GSTR-3B working
17. GSTR-2B import and match against the purchase register
18. TDS payable register with challan mapping and late-payment interest
19. Quarterly TDS return data (Form 140, formerly 26Q)
20. e-Invoice (IRN and QR code), only if turnover is over ₹5 cr
21. e-Way Bill generation and cancellation
22. Opening balance import with bill-wise detail
23. Year-end close: carry balances forward, new numbering for the new year
24. Comparison report: Trial Balance matched against Tally for the Jan–Mar 2027 parallel run
25. Excel/PDF export and printing on letterhead for every report
(26–28, as pasted) Order vouchers: sales and purchase orders, delivery and receipt notes, rejections in/out, memorandum, reversing journal
29. TCS
30. Advance receipts and payments, with GST on advances
31. Recurring vouchers (rent, EMI, salary)
32. Attachments on vouchers (bill image)
33. GSTR-1A amendments
34. IMS: accept, reject or keep pending inward invoices
35. Input credit register: reversals (Rule 42/43, 180 days unpaid) and blocked credit (s.17(5))
36. GSTR-9 annual return data
37. TDS receivable matched against 26AS/AIS
38. Tax-audit exception reports: cash payments over ₹10k, cash receipts of ₹2 lakh or more, cash loans, MSME disallowance
39. Fixed asset register
40. Depreciation: book (SLM/WDV) and income-tax block
41. Asset sale or discard, with profit/loss and block adjustment
42. PF, ESI, PT and LWF payable ledgers fed from HR
43. Holder cash, with Auto/Pick adjustment against invoices
44. Cheque printing and cheque register
45. Party statement of account and balance confirmation letters
46. Credit-limit warning on sales entry
47. Stock valuation method (FIFO or weighted average)
48. Job-work in/out (ITC-04)
49. Cash flow statement (indirect method)
50. Ratio analysis (current ratio, debtor days, creditor days, stock turnover, GP%, NP%)
51. Month-on-month and columnar reports, with drill-down from any total to the voucher
52. Accounts dashboard: cash, receivables, payables, GST due, TDS due
53. Full-year import of Tally vouchers

P2: going beyond Tally
54. Auto-posting from the ERP: sales invoices, GRN/purchases, HR payroll, cash and bank
55. Profit per job or order (job cards linked to costs)
56. AI bill capture: read a bill image into a draft voucher
57. Working sheet for the inverted-duty GST refund (s.54(3))
58. Budgets, and budget vs actual
59. Post-dated cheques and memo vouchers
60. Bulk-payment file for the bank, and payment advice
61. Interest on overdue parties and loans
62. WhatsApp payment reminders
63. Read-only login for the CA, with a comment thread
64. Advance tax working

---

# PARKED — Anik's prompt #3 (arrived 2026-11-20, queued AFTER the feature list above)

Anik's words: "we need to go beyod this not just copy tally features , we ned to build advanced yet simple
also ensure we have exact same gateway of tally like there is in tally and all the keyboard shortcuts same as tally so
that my ca and accountant feels a seamless transition"

Note for that prompt: reproduce the Gateway screen's layout/flow and Tally's key bindings (F4 Contra, F5 Payment, F6 Receipt,
F7 Journal, F8 Sales, F9 Purchase, Ctrl+F8 Credit Note, Ctrl+F9 Debit Note, Alt+C create on the fly, Ctrl+A accept, Esc back,
F2 date, Alt+F2 period, F3 company, Alt+F1 detailed, etc. — verify the list against Tally's own documentation first) under
our own name, not Tally's branding.

The Tally feature map Anik pasted with it (to check coverage against, and go beyond):
1. Masters & Company Setup — Company: multiple companies, group company consolidation, split company at year end, feature
   switches. Accounting masters: groups, ledgers (bill-wise, credit limit, PAN, GSTIN, MSME), currencies, budgets, cost
   centres, voucher types with numbering, price levels. Inventory masters: stock groups and categories, items, units of
   measure (alternate units, conversion), godowns, batches with expiry, bill of materials. Tax masters: GST rate set-up,
   multiple GSTINs, TDS/TCS sections, older VAT/CST/Excise. Excel import of masters and transactions.
2. Invoicing & Accounting — Accounting vouchers: Contra, Payment, Receipt, Journal, Sales, Purchase, Credit Note, Debit
   Note, Reversing Journal, Memo, optional and post-dated. Order and inventory vouchers: sales and purchase orders, delivery
   and receipt notes, rejections in/out, stock journal, physical stock, job-work material in/out, manufacturing journal.
   Sales and purchase cycles: order-based or direct, actual vs billed quantity, zero-value lines, billing templates. Invoice
   output: templates with logo and watermark, MSME number, payment QR or link, digital signature, email and WhatsApp.
   Multi-currency with automatic exchange gain/loss.
3. Inventory — batches, godowns, expiry; BOM, manufacturing journal; job work as principal and job worker; reorder levels;
   valuation FIFO/LIFO/average/standard, job costing, landed cost; stock ageing, item profitability.
4. Taxation & Compliance — composition scheme, separate numbering per GSTIN; GSTR-1/3B direct upload and filing, GSTR-9;
   reconciliation 2A/2B/GSTR-1/3B vs books; IMS; input credit at risk flagged in payables; e-Invoice and e-Way Bill
   connected to the portals; TDS/TCS with return error checks; MSME payables, MSME Form-1; Schedule III and non-corporate
   formats; edit log as MCA requires.
5. Banking — auto matching and BRS, vouchers from imported statements; connected banks (Axis, SBI, Kotak, ICICI);
   e-payment export, payment advice; cheque books, cheque printing, PDCs, deposit slips; UPI/payment links, gateway recon.
6. Credit & Cashflow — bill-wise outstanding, ageing; MSME dues; interest on overdue (simple/compound); cash and funds flow,
   cash flow projection; credit limit, overdue alert on sales entry, reminder letters, payment performance report.
7. Reports & Dashboards — BS, P&L, TB, ratios, day book, registers, cost centres, budget vs actual; custom tiles shared by
   email/WhatsApp; drill-down, search, saved views, filters, column and period comparison.
8. Business Operations — multi-company and consolidation; backup and restore (cloud or local); cost/profit centres with
   job costing; budgets and variance; digital signature on reports.
9. Payroll — employees by department/location, salary structures; attendance (paid, unpaid, piece-work); salary run posted
   to books; PF, ESI, PT, gratuity, income tax returns.
10. Security & Control — data encryption; users, roles, security levels; edit log with version comparison; password policy.
11. AI & Connected Services — document scanned into an entry; WhatsApp sharing (bulk); browser access; remote entry;
    branch sync; e-invoice exchange between buyer and seller.
