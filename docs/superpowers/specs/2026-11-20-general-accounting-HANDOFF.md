# General Accounting — handoff (2026-11-20)

Status: **built, integrated and checked on the local preview. Nothing committed, pushed or deployed; no remote database touched.**
Worktree `~/.config/superpowers/worktrees/ci-erp/general-accounting`, branch `feat/general-accounting` (HEAD = origin/main@89d40a97,
no upstream). Design: `2026-11-20-general-accounting-MASTER-design.md` (on top of v1 `2026-11-20-general-accounting-design.md`).

## What changed

- **A new module, General Accounting**, kept entirely apart from Finance: its own 78 `ga_*` tables, `/general-accounting` screens,
  `/api/general-accounting/*` routes and `ga-*.js` files. Finance and every other module are untouched.
- Shared files touched (wiring only): `client/src/App.jsx`, `client/src/components/AppLayout.jsx`, `client/src/modules.js`,
  `client/src/lib/writeOnce.js`, `server/src/app.js`, `server/src/db.js`, `server/src/notify-categories.js` (+ its test), and
  `server/src/finance-migration-pins.test.js` (lets Finance's pin accept GA's migrations replaying after Finance's).
- Migrations: `supabase/migrations/20261120120000_general_accounting_core.sql`, `…130000_ga_extensions.sql` and ten slice
  migrations `…131000` to `…139500`. `db.js init()` replays them at boot, so **deploying this branch creates all 78 tables in
  production the first time it boots.** Check the production schema before any deploy.
- Fictional demo inputs: `docs/ga-samples/` (Tally masters and Day Book XML, a bank statement CSV, a purchase invoice PDF, GSTINs).

## Where it appears

- Sidebar group **General Accounting**: GA Gateway, GA Overview, GA Vouchers, GA Reports, GA Setup.
- Inside the module, a left rail: Gateway · Overview · Vouchers · Receivables · Payables · Banking · Assets · Reports · Compliance ·
  Planning · Inbox · Integrations · Migration · My work · Setup (Consolidation from Reports and the Gateway).
- The **Gateway** (`/general-accounting`) is Tally's Gateway of Tally with "What needs you" tiles above it. F1 lists every key bound
  on the screen. Tally's keys work wherever GA has the feature (F2 date, Alt+F2 period, F3 book, F4–F9 vouchers, Ctrl+A accept, Esc,
  Alt+G Go To, Alt+C create, Ctrl+Alt+A approvals …). Chrome keeps a few keys for itself, so these moved: Payroll Shift+F4,
  Features Shift+F11, Post-dated Ctrl+Alt+P.

## Workflows checked on the preview (2026-11-20)

| Area | What was walked |
|---|---|
| Vouchers | Day Book, approvals, drafts; a sales invoice entered by keyboard (customer → GSTIN, credit days, due date; HSN 481920 → 5% rule, CGST+SGST) and accepted with Ctrl+A → posted DCC/26-27/0010, its bill raised |
| Receivables / Payables | Open bills, overdue, on account, ageing, statements, MSME, TDS certificates, interest |
| Banking | Accounts and floats, statement lines to match, reconciliation (demo difference ₹0), cheques, bulk-payment file |
| Reports | Trial Balance (balanced), P&L, Balance Sheet (balanced), books, analysis, checks, exports |
| Compliance | Calendar (GSTR-1/3B/9, TDS deposit, Form 140), rules with sources and review, GST returns data, ITC/IMS, TDS, connectors, tax profile |
| Planning | Departments and projects, budgets and budget vs actual, recurring, memo and auto-reversing entries |
| Assets | Register, depreciation run (posted through approval), income-tax blocks, register agrees with the ledgers |
| Inbox / Migration | Invoice read on this computer into a draft; Tally masters + Day Book imported with dry run, duplicates and error report |
| Integrations | ERP sales invoices, payroll months and salary payments posted once each; one "changed at source" exception |
| People | My work (approvals, tasks, comments), record panel on every record, scoped + expiring access (department head limited to Printing; plant login locked out) |

Fixed during the final check: a bill due today counted as overdue on Payables (not on Overview); "Bill —" on a voucher whose
reference was left blank; demo assets carried no cost in the books; demo payroll paid but never booked; demo filing references
all GST-shaped; Tally import gave no warning for names differing only by punctuation (now "LOOKS_LIKE", never merged).

## Local preview

- Open **http://localhost:5941/general-accounting** (Claude's launch configs `general-accounting-api` on 4941 and
  `general-accounting-client` on 5941).
- Logins (all fictional, this Mac only): md@ / acct@ / staff@ / depthead@ / auditor@ / ca@ / plant@ga.dev. The password is in
  `GA-local-preview-logins.txt` in the project folder.
- Data lives in `$TMPDIR/ci-erp-ga-dev`; deleting it rebuilds the demo (books begin 1 Apr 2026) and the demo password must then be
  set again.

## GST portal link (added 2026-11-21)

Compliance › Connectors switches the link Off / Test / Sandbox / Live. Test runs every flow against a local stand-in (nothing leaves the machine; every result marked TEST; no filing confirmed). Sandbox and Live wait for the Quicko module and its server variables. Compliance › GST returns: GSTR-1 / GSTR-3B send, status, file with OTP; GSTR-2B pull; IMS pull and send. IRN and e-way bill operations are on the server only (buttons come with GA's own invoicing). Design, plan and the "Before live" list: docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md; decisions: GA-gst-link-decisions-2026-11-21.md (session folder).

## Gateway, pop-ups, list of ledgers, HSN directory, income-tax rules (added 2026-11-21)

Plan `docs/superpowers/plans/2026-11-21-ga-gateway-ledgers-hsn-incometax.md`, spec `…/specs/2026-11-21-ga-gateway-ledgers-hsn-incometax-design.md`;
build log (rulings, deferred minors) `.superpowers/sdd/2026-11-21-ga-gateway-ledgers-hsn-incometax/progress.md`; decisions in plain words:
`GA-gateway-ledgers-hsn-incometax-decisions-2026-11-21.md` (session folder).

- **Gateway:** one "Gateway of <book>" panel on top (book / period / date chips, what needs you, Tally's four columns, the General
  Accounting tiles), charts below. Ledger on L (opens the list of ledgers); Planning moved to U as "Budgets & planning".
- **Pop-ups:** GA's own dialog (`shell/GaDialog.jsx`) for every GA pop-up — larger, a structured head, key hints at the foot, Esc closes
  only the top one, the on-screen keyboard never hides the buttons. Menus in dialogs are grouped and searchable (`/`). The ERP's shared
  Modal is unchanged.
- **List of ledgers:** Gateway › Ledger (dialog) and Reports › Ledger with no ledger chosen (page): every ledger grouped, balances as on
  the current date, the cursor in the search box, ↑↓ / PgUp / PgDn / Enter / Esc / Alt+C. Not offered to a department-limited login.
- **HSN/SAC directory:** Compliance › Tax codes › HSN/SAC — "Check for a new list" downloads GSTN's public HSN_SAC.xlsx (or "Upload the
  file"), shows what changes, and is applied on a press; typing a code shows GSTN's description, headings and the codes under it, with
  "Verify on the GST portal". Rates stay GA's own. GSTN's file is never kept in the repository.
- **Income-tax rules:** 35 proposed rules + 2 depreciation rules (TCS on scrap 2% v2 — prompts on HSN 4707 lines; TDS fee split v2;
  contract notes v2; interest; benefits; non-residents; Forms 138/143/144, certificates 130/131/133, TCS deposit, advance tax, Form 26
  and the return on the calendar; disallowances; company tax; s.146, s.187) and TDS-INTEREST / TDS-BENEFIT codes. A version that starts
  the same day as the one it replaces now retires it when approved.

**Before live (this round):** apply migration `20261121130000_ga_hsn_directory.sql` deliberately (a deploy never runs GA migrations);
load GSTN's list once from production (Check — if Vercel's region cannot reach tutorial.gst.gov.in, Upload the file); the CA reviews
the 35 + 2 rules (TCS on scrap first); guard the HSN upload against a zip bomb and refuse a download redirected off gst.gov.in; check
the list of ledgers at 2,000 ledgers in a browser; give TCS dates their own switch (today they follow "deducts TDS"); make the Form 140
check read the fee kind picked on the form; the rest of the deferred minors in the build log.

## Needs configuration (not connected in this build)

GST Suvidha Provider for sandbox/live (Quicko; test mode works now), IRP e-invoice and e-way bill (through the same link), TRACES / e-filing (TDS), bank feeds, connected banking
payments, e-mail delivery, WhatsApp Business, cloud storage/backups, AI extraction (PDF text is read locally), digital signatures.
Each needs a provider agreement, credentials in the server's environment and a sandbox first; meanwhile every one has a working
download/upload path, and a filing is only ever "recorded as filed", never "filed", without a connector.

## Needs professional verification (CA)

- **Every rule.** The demo's rule approvals were made by the demo MD login, not a professional. In the real books each rule goes
  through the review step by the CA (proposer and reviewer must differ).
- Proposed, marked "needs professional confirmation": GST r.42 common credit; HSN 4810 at 18%; inverted-duty refund (s.54(3)); MSME
  45-day disallowance under the 2025 Act; additional depreciation; 40% block cap; TCS on scrap; whether the firm must deduct TDS.
- From the slices: book depreciation policy and each asset's block; sale proceeds against a block; how the 180 days are counted; tax
  regime; whether blocks combine across CI and DP; purchase valuation for the ERP purchase integration; payroll classification of
  statutory heads.
- Live-ERP findings to raise: CI-INV-0109 (14 Nov 2026) has one carton line at 18%; CI-INV-0076 (9 Oct 2026) one 12% line;
  `billing_entities.gst_rate` still 18 for CI and DP; turnover band (decides e-invoice); whether the inverted-duty refund is claimed.
- Usage note: a 4-digit HSN (4819) asks to confirm the rate; the rate rules hold 481910 / 481920.

## Not in this wave

W2/W3 (master design §7): stock valuation, job profitability, ITC-04, multi-currency, automatic eliminations, UPI QR, restore,
advance tax, and the live connectors above.
