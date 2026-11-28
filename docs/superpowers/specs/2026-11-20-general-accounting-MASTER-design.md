# General Accounting — MASTER design (all instructions of 2026-11-20 merged)

This supersedes the scope sections of `2026-11-20-general-accounting-design.md` (v1). v1 stays the reference for the data
model (§6), roles (§7), the Foundation (§8.0), ownership rules (§9), the tax rules and their sources (§10), connectors (§11)
and demo data (§12). Where the two differ on SCOPE, this file wins.

Merged inputs (Anik, 2026-11-20): (A) the build brief (complete module, collaboration, automation, compliance, audit,
migration, local preview, nothing deployed); (B) the 64-feature list; (C) Tally's feature map, "go beyond Tally… advanced yet
simple", the same Gateway and keyboard shortcuts as Tally for a seamless move; (D) the shortcut list: bind keys only to what we
have, never to what we lack, and give our own extra features keys of their own. Then (E): "sort out all the instructions…
a beautiful design and a great and strong architecture… simple to use, with all the features it should have."

## 1. Product principles
1. **One source of truth.** Every business event is recorded once, where it happens — sales, purchases, stock, production
   and payroll in their ERP modules, money and adjustments in GA — and reaches the books automatically, traceably, never twice.
   Tally needs re-entry and import/export; GA does not. Order, delivery, receipt, rejection, stock and payroll vouchers are NOT
   duplicated in GA: they already exist in CI ERP and post into GA through posting rules.
2. **Tally-familiar, keyboard-first.** A Gateway home with Tally's layout and flow; Tally's keys for every feature GA has; Enter
   walks a form, Ctrl+A accepts, Esc goes back, Alt+C creates on the fly; Dr/Cr and Tally's group names.
3. **Beyond Tally.** Maker–checker approvals; comments, tasks and documents on every record; a scoped CA/auditor login;
   a compliance engine with versioned, sourced, reviewed rules and a calendar; a document inbox with OCR; dimensions on
   every line with budgets; an attention-first overview; global search and a command palette; real-time multi-user in the
   browser; drill-down to the ERP source document; cash-flow projection; full data export and an audit-grade edit log.
4. **Correct by construction.** Double entry enforced in the database; posted entries immutable (reverse and re-enter);
   month locks; exact decimal money; idempotent integrations; append-only audit with before/after.
5. **Simple.** Plain words, sensible defaults, advanced options folded away; warnings instead of blockers for business
   judgement (credit limits, missing tags, budgets); every screen first answers "what needs me?".

## 2. Architecture
```
 Browser (React)  ── Gateway · Workspaces · Voucher entry · Reports · Command palette · Hotkey layer · RecordPanel drawer
        │  JSON over /api/general-accounting/*  (one router per domain, gaRequire before every transaction)
 Engines (Node)   ── Ledger (vouchers, numbering series, periods, reversal) · Sub-ledger (bills, allocations, advances)
                     Tax (rules registry + GST/TDS/TCS calculators; India module; others pluggable)
                     Banking (accounts, cheques, statements, matching, reconciliation) · Planning (dimensions, budgets,
                     recurring, memo/auto-reversing) · Assets (register, depreciation, disposal) · Compliance (calendar,
                     returns data, validations) · Integration (ERP adapters, posting rules, idempotency, exceptions)
                     Documents (storage, extraction, duplicates) · Collaboration (comments, tasks, notifications)
                     Reporting (statements, registers, ageing, ratios, drill, saved views, exports) · Security (roles,
                     capabilities, scope, audit/edit log)
        │  one PostgreSQL: ga_* tables (RLS on) + read-only adapters over ERP tables (invoices, payments, purchase_bills,
        │  vendor_payments, grns, stock_movements, hr.*)
 Connectors       ── GSP (GST returns, 2B/IMS) · IRP e-invoice · e-way bill · TRACES · bank feeds/e-payments · e-mail ·
                     WhatsApp Business · cloud storage · AI extraction · digital signature — each an adapter that says
                     "Not connected" and offers a working local file workflow until credentials exist (env vars only).
```
Legal entity = book (CI, DP); consolidation reads several books. Jurisdiction = rules + a calculator module (India first).

## 3. Design language (the look)
CI ERP's own luminous light theme (ui.jsx; Pureflix-derived): white→indigo gradients, rounded-2xl cards, slate text, indigo
accents; tabular numerals, amounts right-aligned with Dr/Cr; a compact density toggle for accountants.
- **Gateway (home, `/general-accounting`)**: Tally's two-pane layout — left: book, period, current date, last entry; right:
  menu groups Masters · Transactions · Utilities · Reports · GA extras, each item with its highlighted letter and hotkey and a
  live count ("Day Book · 12 today"). Above it, an Attention strip: approvals waiting, overdue receivables, payables due,
  compliance due, unreconciled bank lines, integration exceptions, my tasks.
- **Workspaces** (Receivables, Payables, Banking, Compliance, Planning, Assets, Reports…): the same frame everywhere —
  PageHeader (title, book, period chip, actions), KPI row, sub-tabs, DataTable with filters and saved views, and a right-side
  RecordPanel drawer (comments · tasks · documents · history with version compare).
- **Voucher entry**: one screen like Tally's (type and number top-left, date top-right, party, lines, tax box, narration);
  Enter walks fields, F2 date, Alt+C create a ledger, Ctrl+A save, Esc back; live Dr/Cr balance; GST/TDS lines computed and
  shown; a bill-wise sub-form on party lines (New Ref · Agst Ref · Advance · On Account).
- **Reports**: Enter drills, Alt+F1 detailed/condensed, Ctrl+F filter, Alt+C add a period column, F2 period, Ctrl+P print on
  letterhead, Ctrl+E export.

## 4. Feature catalogue — every request, where it lives, when
Waves: **W1** = building now (usable end to end on the local preview). **W2** = next round. **W3** = needs outside
credentials/contracts. **ERP** = already in a CI ERP module; GA links and posts from it. **N/A** = does not apply (with why).
Owners: F foundation, S1 planning & masters, S2 receivables/payables, S3 compliance, S4 integrations, S5 banking, S6 reports
& overview, S7a collaboration & access, S7b inbox & migration, S8 core (numbering, year-end, features, consolidation),
S9 Gateway & keyboard, S10 fixed assets.

| # | Request | Wave · owner |
|---|---|---|
| A | Overview (TB, P&L, BS, CF, AR, AP, bank, compliance dates, approvals, department performance, drill to source) | W1 · S6 |
| A | Chart of accounts: groups, ledgers, sub-ledgers (parties, employees), opening balances, mapping, dimensions (cost centres, departments, branches, projects, sites, product lines), tags | W1 · S1 (+ existing opening import) |
| A | Journal workflow: draft, submit, approve, post, reject, reverse, recurring; Dr = Cr; posted immutable; reverse-and-replace | W1 · F, S1 |
| A | AP: bills, notes, due dates, payment approvals, partial payments, withholding tax, ageing, statements | W1 · S2 |
| A | AR: invoices (ERP invoices reused), notes, receipts, allocation, overdue, ageing, statements | W1 · S2, S4 |
| A | Cash & banking: cash books, bank accounts, transfers, statement import, matching, reconciliation, history | W1 · S5 |
| A | Operational integrations: Sales, Procurement, Warehouse, Production, Shop floor, HR & Payroll; no duplicates | W1 · S4 |
| A | Budgets vs actuals by department, branch, project, site, product line, legal entity | W1 · S1 |
| A | Stakeholders: owner, finance staff, department heads, accountants, auditors, external advisors; assignment, comments, documents, review, approval history | W1 · F, S7a |
| A | Reports & exports: TB, GL, journal register, P&L, BS, CF, ageing, BRS, tax summaries, budget vs actual, audit-ready exports | W1 · S6 (+S2, S3, S5) |
| A | Compliance: GST, TDS/TCS, tax codes, GSTIN/PAN, HSN/SAC, place of supply, invoice references, calendar; sourced, versioned, reviewed rules; no filing claimed without an integration | W1 · S3 |
| A | Append-only audit (create, edit, approve, post, reverse, import, export, permissions) with actor, time, source, reason; record-level access where supported | W1 · F, S7a |
| A | Assisted entry: upload, OCR, suggestions with confidence and source, duplicates, human review; automated posting only by policy | W1 · S7b, S4 |
| A | Migration from Tally/spreadsheets: masters, opening balances, historical vouchers; mapping, validation, duplicates, dry run, error report, reconciliation | W1 · S7b |
| A | Exact decimals, transactions, periods and locks, idempotent adapters, env-only secrets, backups and full export | W1 · F, S4, S6 |
| B1 | Ledger master: PAN, GSTIN, state, GST registration type, credit period, credit limit, MSME/Udyam | W1 · S1 |
| B2 | Bank ledger details: account number (last 4 shown), IFSC, cheque book ranges | W1 · S5 |
| B3 | Tax masters: GST rates with history, HSN/SAC codes, TDS sections and rates | W1 · S3 |
| B4 | Numbering series per voucher type and FY (prefix/suffix, restart 1 April, ≤ 16 characters for GST documents) | W1 · S8 |
| B5 | Bill-wise references: New Ref, Agst Ref, Advance, On Account | W1 · S2 |
| B6 | GST on sales/purchase vouchers: CGST+SGST or IGST from place of supply, reverse charge, exempt/nil, round-off | W1 · S2 (calc: F) |
| B7 | TDS on purchase/expense bills: section, threshold, lower-deduction certificate, higher rate without PAN | W1 · S2 (rules: S3) |
| B8 | Bills receivable/payable outstanding, by party and by bill | W1 · S2 |
| B9 | Ageing with user-set buckets | W1 · S2 |
| B10 | MSME payables: due within 45 days and overdue (s.43B(h)) — "Confirm with CA" | W1 · S2 |
| B11 | Balance Sheet horizontal and Schedule III / non-corporate (ICAI) layouts — mapping "Confirm" | W1 · S6 |
| B12 | Closing stock into BS and P&L | W1 · S6 (entered per period by a closing-stock journal); W2 · valuation from ERP stock |
| B13 | Cash book, bank book; sales, purchase, journal registers | W1 · S5 (books), S6 (registers) |
| B14 | BRS: import, auto-match, BRS report | W1 · S5 |
| B15 | GSTR-1 export in the portal's offline format (B2B, B2CL, B2CS, CDNR, HSN, documents issued) | W1 · S3 |
| B16 | GSTR-3B working | W1 · S3 |
| B17 | GSTR-2B import and match against the purchase register | W1 · S3 |
| B18 | TDS payable register, challan mapping, late-payment interest | W1 · S3 |
| B19 | Form 140 (was 26Q) quarterly data with error checks | W1 · S3 |
| B20 | e-Invoice IRN + QR (turnover > ₹5 cr) | W1 · S3: applicability + IRP-format JSON for the portal's offline/bulk tool; W3 · live IRN via IRP/GSP |
| B21 | e-Way Bill generation and cancellation | W1 · S3: JSON for the portal's bulk tool; W3 · live via API |
| B22 | Opening balance import with bill-wise detail | W1 · exists (Setup › Opening Balances) |
| B23 | Year-end close: carry forward, new numbering | W1 · S8 |
| B24 | TB comparison with Tally for the Jan–Mar 2027 parallel run | W1 · exists (Reports › Parallel Run) |
| B25 | Excel/PDF export and letterhead printing for every report | W1 · S6 kit, used by all |
| B26–28 | Sales/purchase orders, delivery/receipt notes, rejections in/out | ERP (orders, POs, dispatch challans, GRNs, QC) · GA drills to them; postings via S4 |
| B26–28 | Memorandum, optional and reversing (auto-reversing) journals | W1 · S1 |
| B29 | TCS | W1 · S3 rules, S2 on sales |
| B30 | Advance receipts/payments with GST on advances (services) — "Confirm" | W1 · S2 |
| B31 | Recurring vouchers (rent, EMI, salary) | W1 · S1 |
| B32 | Attachments on vouchers (bill image) | W1 · S7a |
| B33 | GSTR-1A amendments | W1 · S3 |
| B34 | IMS: accept, reject, keep pending (recorded locally; portal action via GSP in W3) | W1 · S3 |
| B35 | Input credit register: reversals (r.42/43, 180 days unpaid), blocked credit (s.17(5)) — "Confirm" | W1 · S3 |
| B36 | GSTR-9 annual data | W1 · S3 |
| B37 | TDS receivable matched against 26AS/AIS (file import) | W1 · S3 |
| B38 | Tax-audit exception reports (cash payments/receipts limits, cash loans, MSME disallowance) — sections under the 2025 Act: "Confirm" | W1 · S6 (rules S3) |
| B39–41 | Fixed asset register; depreciation book (SLM/WDV) and income-tax block; sale/discard with profit/loss and block adjustment | W1 · S10 |
| B42 | PF, ESI, PT, LWF payables fed from HR | W1 · S4 |
| B43 | Holder cash with Auto/Pick adjustment against invoices | W1 · S5 (accounts), S2 (allocation) |
| B44 | Cheque printing and cheque register | W1 · S5 |
| B45 | Party statements and balance confirmation letters | W1 · S2 |
| B46 | Credit-limit warning on sales entry | W1 · S2 |
| B47 | Stock valuation FIFO / weighted average | W2 · from ERP stock movements |
| B48 | Job work in/out (ITC-04) | W2 · needs the ERP's job-work records |
| B49 | Cash flow, indirect method (and direct) | W1 · S6 |
| B50 | Ratios (current, debtor days, creditor days, stock turnover, GP%, NP%) | W1 · S6 |
| B51 | Month-on-month and columnar reports; drill from any total to the voucher | W1 · S6 |
| B52 | Dashboard: cash, receivables, payables, GST due, TDS due | W1 · S6 |
| B53 | Full-year import of Tally vouchers | W1 · S7b |
| B54 | Auto-posting from the ERP (sales, GRN/purchases, payroll, cash/bank) | W1 · S4 |
| B55 | Profit per job/order | W2 · job costing from ERP job cards and costs |
| B56 | AI bill capture | W1 · S7b local OCR; W3 · AI extraction when a key is configured |
| B57 | Inverted-duty refund working (s.54(3)) | W1 · S3 |
| B58 | Budgets and budget vs actual | W1 · S1 |
| B59 | Post-dated cheques; memo vouchers | W1 · S5 (PDC), S1 (memo) |
| B60 | Bulk-payment file for the bank; payment advice | W1 · S5 |
| B61 | Interest on overdue parties and loans (simple/compound) | W1 · S2 |
| B62 | WhatsApp payment reminders | W1 · S2 tap-to-send links (wa.me); W3 · WhatsApp Business API |
| B63 | Read-only CA login with comment thread | W1 · F, S7a |
| B64 | Advance tax working — individual proprietors: "Confirm" | W2 |
| C1 | Multiple companies; group consolidation | W1 · books exist; S8 consolidated TB/P&L/BS (sum of books, manual eliminations); W2 · automatic eliminations |
| C1 | Split company at year end | N/A · GA is continuous; S8's year-end close does the job |
| C1 | Feature switches per company (F11) | W1 · S8 |
| C1 | Currencies, multi-currency with exchange gain/loss | W2 |
| C1 | Price levels; inventory masters (stock groups, items, UoM, godowns, batches with expiry, BOM) | ERP (products, materials, batches, warehouses, costing) |
| C1 | Older VAT/CST/Excise | N/A · pre-GST, no open periods |
| C1 | Excel import of masters and transactions | W1 · S7b |
| C2 | Stock journal, physical stock, manufacturing journal, job-work vouchers; actual vs billed qty; zero-value lines; billing templates | ERP; valuation postings W2 |
| C2 | Invoice output: logo, watermark, MSME no., payment QR/link, digital signature, e-mail/WhatsApp | W1 · S2 letterhead print + wa.me/mailto; W2 · UPI QR; W3 · DSC, e-mail API |
| C3 | Inventory valuation, job costing, landed cost, stock ageing, item profitability, reorder levels | W2 (reorder levels: ERP) |
| C4 | Composition scheme | N/A today (regular registrations); the rules engine can add it |
| C4 | Direct upload and filing of GST returns | W3 · GSP; W1 · offline files |
| C4 | Reconciliation 2A/2B, GSTR-1 and 3B against the books; ITC at risk flagged | W1 · S3 |
| C4 | TDS/TCS return error checks | W1 · S3 |
| C4 | MSME Form-1 | N/A · an MCA form for companies; both books are proprietorships ("Confirm") |
| C4 | Edit log as MCA requires (with version comparison) | W1 · F audit + S7a compare view |
| C5 | Connected banks (Axis, SBI, Kotak, ICICI), online payments | W3 · bank APIs; W1 · statement upload + bulk file |
| C5 | Deposit slips | W1 · S5 |
| C5 | UPI/payment links and gateway reconciliation | W2 |
| C6 | Cash-flow projection; payment performance report; reminder letters | W1 · S6 projection, S2 performance + reminders |
| C7 | Dashboard tiles (custom) shared by e-mail/WhatsApp; search; saved views; column and period comparison | W1 · S6 tiles + views, S9 search |
| C8 | Backup and restore | W1 · S6 export/backup; W2 · restore into a fresh book |
| C8 | Digital signature on reports | W3 · needs a DSC token/provider |
| C9 | Payroll (structures, attendance, runs, PF/ESI/PT/gratuity, returns) | ERP HR module; GA posts runs and statutory payables (S4) |
| C10 | Encryption, users/roles/security levels, edit log, password policy | Hosting encrypts at rest; GA stores no full account numbers; roles W1 · F, S7a; password policy: ERP login (W2 note) |
| C11 | Document scan to entry; WhatsApp (bulk); browser access; remote entry; branch sync; buyer–seller e-invoice exchange | W1 · S7b, S2 links; browser/remote/sync are inherent (one cloud database); W3 · e-invoice exchange network |
| C/D | Gateway and Tally keyboard shortcuts; command palette; shortcut overlay | W1 · S9 |

## 5. Keyboard (D): rules for the binding table (S9 builds `client/src/lib/general-accounting/keys.js`)
- Every row: Tally key · GA action · scope (global / voucher entry / report / screen) · status (bound · ERP link · not
  available in GA — no key · browser-reserved → alternative). Bind a Tally key only where GA (or the ERP module it links to)
  has the feature. Our extras get keys that clash with nothing Tally uses on that screen.
- Voucher keys: F4 Contra, F5 Payment, F6 Receipt, F7 Journal, F8 Sales, F9 Purchase, Alt+F6 Credit Note, Alt+F5 Debit Note
  (as Anik's list; verify against TallyPrime's documentation); Ctrl+F8 Sales Order / Ctrl+F9 Purchase Order / Alt+F8 Delivery
  Note / Alt+F9 Receipt Note / Ctrl+F4 Payroll open the ERP's own screens; stock journal / physical stock / rejections bind
  only if the ERP has that screen.
- Browser-reserved keys (Chrome on Windows cannot give these to a page: Ctrl+N, Ctrl+W, Ctrl+T, Ctrl+Q, Alt+F4; and F11/F12
  are unreliable): each gets a documented alternative, shown in the overlay; on macOS Ctrl+letter keys are free (Cmd is the
  system key). An installed-app (PWA/kiosk) note goes in the handoff.
- Shared hooks that every screen can use now: `client/src/lib/general-accounting/hotkeys.js` (`useGaHotkeys(bindings,
  { scope })` + a registry the overlay reads) and `client/src/lib/general-accounting/period.js` (`GaPeriodProvider`,
  `useGaPeriod()` with the current date and period; defaults to the current FY when no provider). S9 owns both after W1 starts.

## 6. Route contract (S9 binds keys to these; each owner builds its screen at this URL)
`/general-accounting` Gateway · `/overview` dashboard · `/vouchers` Day Book · `/vouchers/new/:type`
(journal, contra → S1's VoucherForm; receipt, payment, sales, purchase, credit_note, debit_note → S2's forms
`components/general-accounting/arap/{Receipt,Payment,SalesInvoice,PurchaseBill,CreditNote,DebitNote}Form.jsx`, each
`export default function X({ book, can, onDone })`) · `/vouchers/:id` (detail) · `/vouchers/:id/print` · `/receivables/*` ·
`/payables/*` · `/banking/*` · `/reports/:tab` (S6 tab ids: trial-balance, ledger, day-book, journal-register,
sales-register, purchase-register, profit-loss, balance-sheet, cash-flow, general-ledger, ratios, columnar, exceptions,
consolidated, parallel-run, self-approved) · `/compliance/:tab` · `/planning/:tab` · `/assets/*` · `/inbox` · `/integrations/*`
· `/migration` · `/my-work` · `/setup/:tab` (incl. `export`, `features`, `numbering`, `year-end`, `access`).
S9 resolves optional screens with `import.meta.glob` so the shell builds while other parts are still landing.

## 7. Waves after W1
W2: stock valuation FIFO/WAvg from ERP movements and closing stock from it; stock reports; profit per job/order; job work
ITC-04; multi-currency; automatic inter-company eliminations; UPI QR on invoices; payment gateway reconciliation; restore;
advance tax working; password policy (ERP login). W3: every live connector once credentials exist (GSP returns and 2B/IMS,
IRP e-invoice, e-way bill API, TRACES, bank APIs, WhatsApp Business, e-mail, cloud storage, AI extraction, DSC).

## 8. Anik's design direction (2026-11-20, with screenshots of Tally's Gateway, List of Masters and Payment voucher)
"Keep Tally's simplicity — not its design. The design is a modern SaaS with modals, drawers and great connections and
interconnections."

Simplicity, taken from Tally:
1. One focused job per screen; nothing on screen the job does not need.
2. The Gateway is a short list of plain words in sections — Masters: Create, Alter, Chart of Accounts · Transactions: Vouchers,
   Day Book · Utilities: Banking (+ Import, Export, Year-end) · Reports: Balance Sheet, Profit & Loss, Stock Summary (ERP link),
   Ratio Analysis, Display More Reports, Dashboard — one highlighted row, Up/Down + Enter, a highlighted hot letter on every item
   (typing it opens the item), plus our extras (Approvals, My work, Inbox, Compliance) in their own section.
3. Create and Alter open a type-to-filter list (a command-palette modal) grouped in sections — Accounting masters (Group, Ledger,
   Voucher type/numbering, Cost centre/dimension, Budget), Statutory masters (GST registration, HSN/SAC and GST rates, TDS nature
   of payment, TCS nature of goods), Statutory details (Company GST, TDS, TCS, PAN details) — typing filters, Enter opens the form
   in a modal (short forms) or a right drawer (long forms). "Change company" sits in the same list.
4. Voucher entry shows only: type and number, the date with its weekday (F2), the account with its current balance, the
   particulars with amounts (a ledger's current balance shown as it is picked), and the narration. GST/TDS lines and the bill-wise
   sub-form appear only when they apply. Enter walks the fields; Ctrl+A accepts; Esc asks before leaving unsaved work.
5. Every screen shows its keys: a slim bottom bar for the screen's verbs (A Accept · Q Quit · D Delete · X Cancel) and a right
   rail for its other actions with their keys (F2 Date, Alt+C Create, Ctrl+I More details, Ctrl+O Related, L Optional, T
   Post-dated…) — all clickable with the mouse as well. Only actions GA really has.
6. A find bar at the top (Alt+F) searching masters and transactions; the top menu (Company, Data, Import, Export, Share, Print,
   Help) as a slim header of the module, each with its key.

Modern SaaS, beyond Tally:
7. Modals for create/alter and confirmations; right-side drawers for details, related records and the RecordPanel (comments,
   tasks, documents, history); the page underneath keeps its place, filters and scroll.
8. Interconnections everywhere: every party name, voucher number, bill reference, ledger and amount is a link. A party opens its
   drawer (balance, open bills, ageing, recent vouchers, documents, contacts, quick actions: receive, pay, statement); a voucher
   number opens the voucher drawer (lines, taxes, bills settled, bank match, source ERP document, approvals, comments); an amount
   drills to the entries behind it; a breadcrumb shows the drill path and Esc walks back up it; "Related" (Ctrl+O) opens a drawer of
   the related reports and records.
9. Calm modern visuals: CI ERP's luminous theme, generous spacing, hairline borders, clear focus rings, tabular numerals,
   instant feedback (optimistic but honest), skeletons instead of spinners, no Tally colours, fonts or yellow bars.
