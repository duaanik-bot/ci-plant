# General Accounting — Gateway first, pop-ups, the list of ledgers, the HSN directory, the income-tax rules (design, 2026-11-21)

Anik's queued prompt of 11-21 (parked until the GST portal link closed), parts (a)–(d). Approved 11-21: "Yes go ahead" to the mockup
(`ga_gateway_first_and_tally_ledger_list_mockup`), the HSN plan and the income-tax rules. Part (e), General Accounting's own invoicing
and procurement, is NOT in this round: it gets its own design conversation next.

Nothing is committed or deployed (CLAUDE.md). Worktree `~/.config/superpowers/worktrees/ci-erp/general-accounting`, branch
`feat/general-accounting`. Research behind this: `2026-11-21-ga-hsn-directory-notes.md`, `2026-11-21-ga-income-tax-rules-notes.md`,
`2026-11-21-ga-income-tax-research-report.md` (the research agent's full report, with its official URLs).

## Intent

- "Put the gateway block above and the charts under that … give more design to that Gateway block." Today the Gateway draws the
  attention strip, then the charts, then the cards; the cards are hard to find.
- "Improve the modal size and structures … more appealing." General Accounting's pop-ups are the ERP's shared `Modal` at its
  default `max-w-xl`, a plain title and a body.
- "When we go to the ledgers, all the ledgers should be visible … like Tally. The complete list, and I should be by default in the
  search bar, type, get the ledger, and just Enter into it." Today Reports › Ledger opens on an empty "Choose a ledger…" picker
  whose list appears only after typing.
- "Link up this software with the HSN system so that whenever we type in a code … its narration." GA's HSN list is typed by hand.
- "Find the relevant [income-tax] rules for our industry … put them in our system wherever relevant."

## Goals / non-goals / anti-goals

Goals: the Gateway block on top, drawn as Tally's four columns; every GA pop-up larger and structured; a Tally list of ledgers;
GSTN's official HSN/SAC list inside GA with the description as you type; the income-tax gaps added as proposed, sourced rules.

Non-goals: GA's own invoicing and procurement (next round); changing the ERP's shared `Modal` (the rest of the ERP is untouched — GA
stays independent); GST rates from the HSN file (it has none); computing new income-tax figures that no screen asks for yet
(advance-tax working, disallowance working, company tax) — those rules are recorded and reviewed now, and used when a screen needs them.

Anti-goals: a rule that drives a figure before a second person approves it (every seeded rule is PROPOSED, as today); the GSTN file
committed to the repository (GSTN's terms forbid redistribution, and the ci-erp repository is public); a refused save because a code
is not in GSTN's list (warn, never refuse — "no hard blockers"); scraping the GST portal (captcha; GSTN's terms forbid it).

## Approaches considered

- Pop-ups. (1) Restyle the ERP's shared `Modal` — every module changes, against "keep GA independent". (2) **GA's own dialog,
  `GaDialog`, with the shared Modal's props, and every GA file importing it in place of the shared one — chosen**: GA changes, the ERP
  does not, and one import line per file moves a pop-up over. (3) Restyle pop-ups one by one — slow, uneven.
- List of ledgers. (1) Make the picker open its list on focus — still a dropdown, not Tally's screen. (2) **A full-page list (Reports ›
  Ledger with no ledger chosen) and the same list in a dialog (from the Gateway and the statement's "Change ledger") — chosen.**
- HSN. (1) Ship the file in the repo — redistribution, refused. (2) Call the portal's search — captcha, terms. (3) **The server
  downloads GSTN's public file on an admin's press (or takes the file an admin downloaded), keeps it in a shared table, and every code
  field looks codes up there — chosen.**
- Income tax. (1) Hard-code rates in the forms — against the rules registry. (2) **New versions and new keys in the rules registry,
  proposed with their official sources, read by the readers that already exist (TDS/TCS forms, the compliance calendar, the fixed-asset
  blocks) — chosen.**

## A. The Gateway block first

- One panel at the top, "Gateway of <book name>": the book / period / date chips (F3, Alt+F2, F2) and the last-entry line in its head,
  the attention strip's figures as chips under it, then the Gateway's sections. Charts below the panel; the key bar at the foot.
- The sections: **Masters · Transactions · Utilities · Reports as four column cards side by side** (each with its own tinted icon head),
  each item a row — icon, the label with its letter lit, its live count (blue) or its short line, its key chip. **General Accounting**
  (approvals, my work, inbox, compliance, integrations, planning, fixed assets) as a row of tiles under the four columns, inside the
  same panel. Narrow screens: the columns wrap two by two, then one.
- Reports gains **Ledger (L)**, which opens the list of ledgers. Planning gives up L: it becomes **"Budgets & planning" on U** (the
  only free letter in its name; G is the ERP's chord key). My call; costs one relearned letter.
- Keys: Up/Down walk the items in Tally's single-list order (Masters top to bottom, then Transactions, …); Left/Right jump to the
  neighbouring column at the same row (clamped to its last item); letters and Enter as today. Wrapped onto two rows, Left/Right still
  follow the column order.

## B. Pop-ups (GaDialog)

- `client/src/components/general-accounting/shell/GaDialog.jsx`: the shared Modal's props (`open, onClose, title, children, footer,
  wide, size, layer`) plus `icon` (a lucide icon), `subtitle`, `keys` (key hints for the foot: `[{ key, label }]`).
- Sizes: default `md` = `max-w-2xl` (was `max-w-xl`), `wide` → `max-w-5xl`, `xl` → `max-w-[1400px]`, plus `lg` = `max-w-3xl`.
- Head: an icon tile, the title, the subtitle under it, an Esc chip that closes. Body scrolls. Foot: the key hints on the left, the
  buttons on the right. On a phone it is the shared Modal's bottom sheet (GaDialog hands over to it), so touch behaviour is unchanged.
- Every GA file that imports `Modal` from `ui.jsx` imports GaDialog instead (the JSX stays `<Modal …>`). ConfirmDialog and the
  shared Drawer are left as they are.
- Menus in dialogs (MenuDialog: Display More Reports, Vouchers, Import, Export, Book, …): bigger, their groups in columns, and
  searchable — `/` (or a click) puts the cursor in a search field that narrows the items by label and keywords; while the field is
  empty and unfocused, letters open items as Tally's do. Display More Reports is regrouped: **Statements** (Trial Balance, Balance
  Sheet, Profit & Loss, Cash Flow, Ratio Analysis), **Books** (Ledger, General Ledger, Day Book, Journal Register), **Registers**
  (Sales, Purchase, Month-on-month), **Outstanding and planning** (Receivables, Payables, Cash-flow projection), **Checks** (Exceptions,
  Self-approved, Parallel Run, Mapping, Consolidated, Closing stock). Letters unchanged. The flat `GA_REPORT_LIST` stays for Go To.

## C. The list of ledgers

- `LedgerList`: every ledger of the book, grouped under its group (groups in chart order, ledgers A–Z inside), each with its closing
  balance as on the current date (F2), Dr/Cr; switched-off ledgers dimmed and marked, at the end of their group. The count in the
  head ("142 ledgers").
- The cursor starts in the search box. Typing narrows by name, code, group or the linked party's name; groups with nothing left
  disappear. ↑/↓ move the lit row (kept in view), PgUp/PgDn a page, Ctrl+Home/Ctrl+End first/last, **Enter opens the lit ledger's
  statement** for the session period, Alt+C creates a ledger (with the `ledger` right) and the new one is lit, Esc closes (dialog) or
  clears the search (page).
- Where: Reports › Ledger with no ledger chosen is the list, full page. The Gateway's Ledger (L) opens it in a GaDialog. The statement
  keeps its ledger in a "Change ledger" button that opens the same dialog.
- Balances come from the trial balance as at the current date (one read). A login limited to some departments sees names only (as it
  sees no charts). Smooth with 2,000 ledgers.

## D. The HSN/SAC directory

- **The source:** GSTN's `https://tutorial.gst.gov.in/downloads/HSN_SAC.xlsx` (sheets HSN_MSTR, SAC_MSTR; codes and descriptions; no
  rates). The server downloads it when a person with the `compliance` right presses **Check for a new list** (a plain download of a
  public file: nothing is sent), or takes the same file uploaded by that person (the workaround when the server cannot reach GSTN).
- **Kept** in a table all books share (`ga_hsn_directory`: code, goods/services, description, active), with a log of every file read
  (`ga_hsn_directory_loads`: URL, Last-Modified, ETag, SHA-256, counts, who, when, status pending/applied/discarded, the diff). Cleaned
  on reading: leading zeros restored by the file's own digit groups (2/4/6/8), spaces inside codes removed, `_x000D_` and stray `~`
  removed, SAC numbers read as text, duplicates collapsed.
- **Every file is reviewed before it is applied:** a check that finds a new file records it as pending with what changed (new codes,
  changed descriptions, codes gone); Apply writes it in one transaction; a code gone is made inactive, never deleted. The first file is
  "21,928 goods codes and 681 service codes to add" (21,935 rows; seven repaired codes repeat codes the file also has whole). An unchanged file (same ETag and hash) says "Up to date (GSTN's file of <date>)".
- **Lookup:** typing a code shows its official description, its 2-, 4- and 6-digit headings, and the codes under it (to pick from);
  typing words finds codes by description. A code not in the list: a warning, never a refusal. A "Verify on the GST portal ↗" link opens
  `https://services.gst.gov.in/services/searchhsnsac` in a new tab.
- **Where:** Compliance › Tax codes › HSN/SAC (the code field of the add/alter dialog; the drawer shows the official text and headings;
  the panel's head shows the file in use and the Check button). The same lookup is what GA's own invoice lines will use (part e).
- **Rates** stay GA's own (`ga_hsn_codes.gst_rule_key`, the rules registry). The source is acknowledged on screen ("HSN/SAC list:
  GSTN, file of <date>").

## E. The income-tax rules

Added as PROPOSED rules (each with its section, the official page it was read on, the date read and its confidence), reviewed in
Compliance › Rules before any of them drives anything. Only the real gaps — the registry already holds TDS deposit (with March by 30
April), TDS interest, the cash limits (with ₹35,000 for goods carriages), MSME, Form 140, and the depreciation blocks for plant,
computers, buildings, furniture, cars and intangibles.

- **TCS on scrap, corrected:** IN.TCS.SCRAP version 2 — 2% (s.394(1) Table Sl.4, Finance Act 2026), 5% without PAN, none against a
  buyer's Form 127 (scrap for manufacturing); collected on debit or receipt, whichever is earlier. Effective date assumed 1-4-2026.
- **TDS rates:** fees split (professional 10%, technical 2%, royalty including software licences 10%, directors' fees 10% with no
  threshold) as IN.TDS.393.PROF version 2; interest other than on securities 10% over ₹10,000; benefits or perquisites to business
  associates 10% over ₹20,000; the contract rule's notes (job work with the payer's material is work, with the job worker's own material
  a purchase of goods; manpower supply is work; a transporter with ten carriages or fewer and a PAN declaration: nil) as IN.TDS.393.
  CONTRACT version 2; non-residents (s.393(2)), lower/nil certificates (s.395), salary (s.392) as reference rules.
- **Statements, certificates, fees:** Forms 138 (salary), 143 (TCS) and 144 (non-resident) on the compliance calendar like Form 140;
  certificates 130 (15 June), 131 and 133 (15 days after each statement's due date); TCS deposit by the 7th; the late-statement fee
  (s.427), the penalty (s.461), failure to deduct or collect (s.448/449).
- **Depreciation:** the energy-saving / pollution-control / renewable-energy block at 40%; what counts as actual cost (s.39).
- **Disallowances:** TDS default (s.35: 30% resident, 100% non-resident, allowed when paid); statutory dues only when paid by the
  return date (s.37); employees' PF/ESI share by the return date (s.29(1)(e)); related-party excess (s.36(2)).
- **Audit and returns:** tax-audit limits (s.63); Form 26 (30 September) and the company return (31 October) on the calendar; the fee
  for an unaudited return (s.428(c)); belated, revised and updated returns.
- **Advance tax:** 15/45/75/100% by 15 June, 15 September, 15 December, 15 March on the calendar (s.408); interest (s.424, s.425).
- **Company tax, other:** the company rates and regimes (s.199/200/201), MAT at 14% as a final tax (s.206), s.146 (additional
  employee cost), s.187 (offer electronic payment above ₹50 crore), TDS our customers deduct from our sales (393 T8(ii)), transition.
- Confidence: `verified` only where the research read the government page's text; anything whose effective date or applicability was
  not seen is `needs_professional_confirmation`, and says what to confirm.

## Left to the builder

Exact colours and spacing within the GA palette; the lit-row and scroll mechanics; the diff's sample sizes; the rule wording (plain,
in the house style of `ga-tax-rules-seed.js`). Every call a builder makes goes in the SDD ledger as a Ruling.
