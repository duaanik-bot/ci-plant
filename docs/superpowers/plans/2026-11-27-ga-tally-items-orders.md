# General Accounting — Tally's items, invoice lines and Sales Orders through the import (Implementation Plan)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to
> implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. **This project forbids `git commit`**: no task commits,
> and every "commit" step of the skills is skipped (say so in the report). As in this worktree's earlier ledgers, BASE for every task is
> origin/main@89d40a97 with the uncommitted GA tree on top, and a task's review package is the diff of the worktree against a snapshot taken
> just before the task (`snap-task-N/` in the plan's workspace), never a git range.

**Goal:** GA's Tally import brings in the stock items, the item lines and headers of invoices, bills and notes, the Tally-made IRNs and
e-way bills, and the Sales Orders. Every line becomes an ERP item through GA's one bill form, and every order a GA sales order. Each
voucher's accounting entry stays what today's accounts-only import posts, except GST on purchases, which moves to the Input ledgers.

**Architecture:**
- **Two new import purposes on the existing Migration pipeline:**
  - `items`: stock items, groups and units, mapped to the ERP's lists through proposals and a keyboard checking screen.
  - `orders`: Sales Orders, which become GA sales orders with a source key and Tally's pre-closures.
- **The extended `vouchers` purpose.** It sends sales, purchases and notes through the bill form "as in Tally", a server-side commit
  option. Each is checked against the plain voucher, and falls back to it when the two differ.
- **The ERP side.** Missing parties and items become an additions list. An ERP-side command-line loader creates them through the ERP's own
  code, so GA never writes an ERP table.
- **Outside the repository.** A local loader copies the live ERP's lists into the real-books copy, read-only, and rebuilds the copy.

**Tech Stack:** Node/Express, Postgres (local embedded; GA migrations replayed by `server/src/db.js init()`), React + Vite, `node:test`.

**Spec:** `docs/superpowers/specs/2026-11-27-ga-tally-items-orders-design.md` (approved by Anik, 27 Nov 2026). Section numbers below (§8.5 …)
are the spec's. "Call N" is a call in the spec's §11.

## Global Constraints

- **Nothing ships.** No `git commit`, no `git push`, no deploy, no migration applied to a remote database. Local preview only.
- **The repository is public.**
  - Every party, item, figure, GSTIN, PAN, IRN, e-way bill number and address in code, tests, samples, fixtures and this plan is invented.
  - Nothing from Anik's Tally export or his live data goes into the repository, not even counts. Real exports are read only on his Mac, by
    the local loader (Tasks 17–18).
- **GA never writes an ERP table** (`customers`, `vendors`, `products`, `materials`, `tools`, …) in GA code.
  - The additions loader (Task 9) is ERP code: `server/src/erp-additions.js` and `scripts/erp-additions-load.mjs`. No GA file imports it.
  - Tests may insert ERP rows as setup.
- **The live ERP is read only through the sanctioned read-only connection.** That's `~/.config/ci-erp/live-db.env`, the session pooler on
  port 5432, `SET default_transaction_read_only = on`, and a `READ ONLY` transaction, proven by a temp-table probe that fails. Nothing is
  written there. Only the local loader's step 0 reads it (Task 17).
- **One posting path for documents with lines:** the bill form. Its one row writer (`gaArapWriteRows`, `ga-trade-rows.js`) writes
  `ga_arap_lines`/`ga_arap_details` (spec §6).
- **The books don't move.** An imported voucher's per-ledger debits and credits, and its bills, equal what the accounts-only import posts
  for the same Tally entry. The one exception is GST on a purchase or vendor debit note, which goes to the Input ledger beside Tally's
  (Task 7; spec §3 goal 2).
- **"As in Tally" is a server-side option.** It's the fifth argument of `gaArapCreateEntry`, passed only by the migration commit. No request
  body sets it and no route passes it (spec §8.8).
- **Unchecked choices are used only with `GA_MIG_UNCHECKED=use`,** which only the real-books copy sets. Everywhere else an unchecked choice
  is undecided (R1; spec §8.6, §10).
- **Warn, don't refuse.** A refusal, or a fallback to the plain voucher, only where the books, the record or the GST portal would be wrong.
- **No stock moves, and no portal requests.**
  - Item lines never move stock. Godowns, batches, opening stock, price lists and standard costs are not imported.
  - No IRN or e-way bill request for an imported document, live or test.
- **Number formats:**
  - Money is whole paise (`gaToPaise`/`gaFromPaise`).
  - Rates have at most four decimals (`gaRateE4`, `gaArapUnitRateE4`), quantities at most three (`gaArapQtyE3`).
  - Dates are `'YYYY-MM-DD'` TEXT with the format CHECK.
  - Tally's third decimal is read to the paisa, as today.
- **Book ids:** every new row carries `book_id`, and a child points at its parent through `(id, book_id)`.
- **Migration house pattern:**
  - `set local lock_timeout = '1s';`
  - idempotent DDL only (`IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, constraints dropped `IF EXISTS` then added), and no DML;
  - RLS on for every new table, with `anon`/`authenticated` revoked;
  - the guarded realtime block listing every new table;
  - the header lines `Mirrored locally by server/src/db.js init()` and `NOT applied to any remote database`.
- **Routes:**
  - written `r.<verb>('/general-accounting/…'` at column 0, with the handler inline;
  - `gaRequire(req, cap, bookId)` before `tx()`;
  - the logic in a `ga-*.js` module taking `(qc, oc, …)`;
  - every write appends its `gaAudit` row in the same transaction;
  - handlers end `catch (e) { next(gaMapDbError(e)); }`.
- **Client code:** no `Object.hasOwn`, no `.at(`, no "sundry debtors/creditors" wording, no `localStorage`/`sessionStorage`. Light theme
  only.
- **Keys:**
  - type to narrow; ↑/↓ move; Enter accepts and moves on; Esc steps back.
  - Every key a new screen binds has a `GA_SCREEN_KEYS` row (`client/src/lib/general-accounting/keys.js`).
  - Its screen file is in `SCOPE_FILES` (`server/src/ga-keys.test.js`).
- **Commands:**
  - Pure: `cd server && node --test src/<file>.test.js`.
  - Postgres: `cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/<file>.test.js`.
  - Everything: `npm run verify` at the worktree root. It never boots Postgres, so run the task's pg files by hand.
  - Never `node --test src/` (it boots the API).
- **The real-books copy is rebuilt only on Anik's word** (call 20). The executor asks him before the loader wipes it (Task 18).

## Rulings this plan makes

Where §9 left a call to the builder, or the code or the export showed that the spec's wording would break something. The handoff lists
them for Anik.

- **R1 — the unchecked switch.**
  - `gaMigUseUnchecked()` reads `process.env.GA_MIG_UNCHECKED === 'use'` at call time. Only the session folder's `.claude/launch.json` entry
    `ga-real-books-api` sets it.
  - Anywhere else, an unchecked item choice is undecided (its lines come in as flagged ledger lines), and an unchecked party `add` is
    ignored.
  - Why: the spec's live switch shows an unchecked choice as undecided, and no request may change that.
- **R2 — which ERP list an item is matched against.** The file's own use of the item decides, because Tally's stock groups are the
  company's own words.
  - Sold, ordered or noted to a customer: the products of the ERP customer its parties link to (sibling ledgers count as their primary,
    Task 6), or all products when none links.
  - Only bought: the materials, then the tools. A material is proposed as a board by GSM and sheet size when the name gives both.
- **R3 — proposals aren't stored.** They're computed whenever the Items screen asks, and when the items commit writes unchecked choices.
  The map stores only the choice, whether it's checked, its reason, and who and when.
- **R4 — the unchecked choices (call 19).** With R1 on, the items commit writes one for every staged item with no choice:
  - a confident proposal → `match`;
  - a service, freight or charge (from its group's or unit's words) → `ledger_lines`;
  - anything else → `add`.

  For each party in an item's use with no choice and no linked ledger, it writes an unchecked `add`.
- **R5 — the ERP-side loader.** `scripts/erp-additions-load.mjs` does a dry run by default; `--apply` writes.
  - **Live check.** It judges the host pg would connect to before connecting: `localhost`, `127.0.0.1` and `::1` are local. Any other host
    is live and refused without `--live`, and with `--live` every unchecked row is left out.
  - **Re-runs** find:
    - a product by `draft_source = 'tally:<GUID>'`;
    - a customer or vendor by GSTIN, else by name (case and spaces ignored);
    - a material by name and category.
  - **How rows are made.**
    - Products: through `createDraftProduct`.
    - Customers, vendors and materials: through `erpMasterInsert(oc, table, body, by)`, which is extracted from the generic masters
      route. The route then calls it too.
- **R6 — the order number is the line's `BATCHALLOCATIONS.LIST/ORDERNO`**, so there's one GA order per party and ORDERNO (§8.7).
  - The entry's `REFERENCE` becomes `our_ref`.
  - A Sales Order entry's `VOUCHERNUMBER` is blank on some entries, so it's kept only among the order's source entries.
- **R7 — Tally's order pre-closures are carried.**
  - The spec said the data had none, but the export has pre-closed order lines (`ORDERPRECLOSUREQTY`, `ORDERPRECLOSUREDATE`,
    `ORDERCLOSUREREASON`). Leaving them out would make pending higher than Tally's, which the spec lists as an anti-goal.
  - A line's `closed_qty` is the order entry's pre-closure quantity for it, else an invoice line's, never both.
    - `closed_reason`: `Closed in Tally on <date>: <reason>`.
    - `closed_at`: the pre-closure date.
    - Audited `'sales_order'` `'close'`, with source `import`.
  - Cost if wrong: pending lower than Tally's by those quantities. Task 15's pending check shows it.
- **R8 — an invoice line's order line.**
  - The order is the GA order with this party and the line's ORDERNO, found by its source key.
  - Within that order: the first line with the same item and something pending, in line order; else the first line with the same item.
  - When there's no link: an ORDERNO of `Not Applicable` (or blank) gets no note. An order that isn't in the books gets one note per
    entry, naming the line and the order number. The header's `buyer_order_no` keeps Tally's `BASICORDERREF` either way.
  - An inventory entry with several batch allocations takes the first one's order and notes the others (none in the export).
- **R9 — a note line's document line.**
  - The document:
    - for a credit note, the posted sales invoice of the same party whose `issued_number` is the note's Agst Ref bill name;
    - for a vendor debit note, the posted purchase bill whose bill reference is that name.
  - Within it: the first line with the same item not yet fully noted, in line order (`gaAgainstLinesOf`).
  - None → no link, and the line still comes in.
- **R10 — tax as given (call 4).**
  - The build works out GST per line as always, then compares each head (CGST, SGST, IGST) with the entry's Tally tax-ledger amounts.
  - Total absolute difference ≤ 100 paise: each head's difference goes on that head's tax row of the line with the largest taxable value
    (ties: lowest line number). The note `tax_from_tally` names the paise.
  - More than 100 paise: the problem `tax_differs`, and the entry falls back.
- **R11 — amounts, rates and round-off as given.**
  - A line's taxable value is Tally's amount (`amount_paise`); qty and rate stay as Tally had them.
  - When qty × rate (half up) differs from the amount, there's one note `qty_rate_differs` per entry, naming the lines.
  - A zero-value line is allowed.
  - Rates are taken as confirmed, with no warning per line, and one note `rates_from_tally` per entry.
  - Round-off is Tally's amount (`round_off_paise`) on Tally's round-off ledger, never worked out.
- **R12 — the equality check (§8.8).** It compares the built lines and allocation plan with the plain plan's lines and `picks`:
  - per ledger, the total debit and the total credit;
  - the party's New Ref bills (name → paise);
  - its Agst Ref settlements (name → paise).

  GST rows aren't compared. Both sides apply the GST split (Task 7).
- **R13 — fallbacks are said on the row.**
  - Each is a warning `FORM_FALLBACK` with the reason's own code in `reason`:
    - `BILLS_DONT_FIT`, `CASH_PARTY`, `NOTE_INVOICE_MISSING`, `NO_SUPPLIER_BILL_NO`, `TDS_TCS_LINE`, `ITEM_NO_LEDGER`;
    - `TAX_DIFFERS`, `ACCOUNTS_DIFFER`, `SPLIT_HEAD_MANY`, `FORM_REFUSED`.
  - The row's `came_as` is `'voucher'`; a row that came in through the form is `'form'`.
- **R14 — an order held elsewhere isn't made.** That's an order whose party and number a GA order not from this import already holds (not
  cancelled). The row gets `ORDER_HELD`, and invoice lines naming that number get no link.
- **R15 — "changed in Tally since it was imported".**
  - An order's fingerprint is the SHA-256 of its entries' GUIDs and its lines (item, qty, rate, due date, pre-closure).
  - A re-run that finds the order by its source key with another fingerprint stages `ORDER_CHANGED` and changes nothing.
- **R16 — the GST split.**
  - The Input ledger is named `Input <Tally's name>`, sits in the same group, and takes the input role.
  - A head is split only when the book has no active ledger with that head's input role.
  - The 1 April balance stays on Tally's ledger (call 23).
- **R17 — a recorded IRN or e-way bill hangs off a `ga_gst_requests` row:**
  - `system` `'irp'` / `'ewb'`, `operation` `'irnRecord'` / `'ewbRecord'`, `provider` `'tally'`;
  - `mode` `'live'`, `status` `'accepted'`, `finished_at` now;
  - `idempotency_key` `tally:irn:<GUID>` / `tally:ewb:<GUID>:<n>`;
  - `subject` as `gaIrnGenerate` sets it, `gstin` the book's, `payload` `{}`, `summary` `{ "from": "tally" }`.

  An IRN that isn't 64 hex characters, or an e-way bill number that isn't 12 digits, isn't recorded and is noted.
- **R18 — new samples.** The samples are `docs/ga-samples/demo-tally-items-masters.xml` and `demo-tally-items-daybook.xml`. The two
  existing samples stay as they are, because the demo seed and today's tests pin them.
- **R19 — the additions list is JSON.**
  - `GET /general-accounting/migration/additions?book=` answers `{ book_id, made_at, rows }`.
  - The loader's result file is `{ results: [{ key, erp_id }] }`, taken back by `POST /general-accounting/migration/additions/results`.
  - Keys:
    - `item:<GUID>` for an item;
    - `party:<normalised Tally name>` for a party, normalised by `gaNormName` (`ga-import.js:99`).
- **R20 — an order line needs an item.** In the copy, R1's unchecked choices count. An undecided or `ledger_lines` item leaves the line
  out with `ORDER_LINE_NO_ITEM` (§8.7).
- **R21 — items are staged from the Day Book file,** which carries them as dependent masters. Each item carries its use, counted from the
  same file's vouchers (cancelled, optional and deleted ones left out). The screen lists only used items unless asked for all.
- **R22 — a ledger line's GST from its master.** The vouchers upload attaches, to each ledger line without GST of its own, the GST
  settings of that ledger's master from the same file (`gst.from: 'ledger'`), so the server needs no second file (call 18).
- **R23 — Tally's header blocks.** Checked against the export: where the two blocks differ, the e-way bill's consignee matches
  `BASICBUYERADDRESS.LIST`.
  - Bill-to: `PARTYMAILINGNAME`, `ADDRESS.LIST`, `STATENAME`, `PARTYPINCODE`, `PARTYGSTIN`.
  - Ship-to: `CONSIGNEEMAILINGNAME` (else `BASICBUYERNAME`), `BASICBUYERADDRESS.LIST`, `CONSIGNEESTATENAME`, `CONSIGNEEPINCODE`,
    `CONSIGNEEGSTIN`.
  - Dispatch-from: `DISPATCHFROMNAME`, `DISPATCHFROMADDRESS.LIST`, `DISPATCHFROMPLACE`, `DISPATCHFROMPINCODE`, `DISPATCHFROMSTATENAME`.
  - A purchase's `supplier_address` is its bill-to block.
- **R24 — other header fields.**
  - `BILLOFLADINGNO`/`BILLOFLADINGDATE` → `lr_no`/`lr_date`.
  - `BASICORDERTERMS.LIST` lines → `delivery_terms` (joined, ≤200).
  - `BASICDUEDATEOFPYMT` ("30 Days") → `due_date` = date + days (`gaTallyCreditDays`). An unreadable one gives no due date and a note.
  - `PLACEOFSUPPLY` isn't used: the form works it out from the party (§8.8).
- **R25 — e-way bill transport mode.** Tally writes `<digit> - <word>`. The leading digit maps 1 → `road`, 2 → `rail`, 3 → `air`,
  4 → `ship`.
- **R26 — what counts as a Sales Order:** a voucher whose Tally type, or that type's parent in the file's voucher types, matches
  `/\bsales?\s+order\b/i`.
- **R27 — no part numbers.** The export's stock items carry no part-number tag with text, so the reader reads none. Aliases are the
  bridge §8.2 means.
- **R28 — Tally's item name leads to the choice.** An inventory entry names its item by `STOCKITEMNAME`, but a choice is keyed by GUID.
  `gaMigItemKeysOf` maps `gaNormName(name)` to the GUID through the book's newest items import. A renamed item (same GUID, new name) is
  found under its new name.

## Review Focus

1. **A Tally item renamed between two exports (same GUID):** the choice holds, the screen shows the new name, and a re-import posts nothing
   twice. Task 5.
2. **A sales invoice billing an order line after Tally pre-closed it:** it posts with `order_closed`, and the line shows as over-billed
   rather than going negative. Task 13.
3. **A credit note against an imported invoice that fell back (so it has no line rows):** it comes in through the form with
   `against_voucher_id` only. Its quantity line warns `note_qty_no_line`, and nothing throws. Task 13.
4. **An item's choice changed after documents posted with the old one:** the posted documents don't change. The answer says the change
   takes effect when the copy is rebuilt, with the count of posted lines. Task 13.
5. **A purchase whose only inventory entry is Tally's empty one** (no stock item, no amount), as accounting-invoice purchases carry it:
   it's built with ledger lines only, and never with an empty item line. Task 11.

---

## The files

| File | Responsibility | Task |
|---|---|---|
| `supabase/migrations/20261127120000_ga_tally_items.sql` | two staging tables, new columns, the new map kinds and purposes | 1 |
| `server/src/ga-pg-tally-fixtures.js` | `gaTallyBoot` and `gaTallyChain` (not a `*.test.js`) | 1, 13 |
| `docs/ga-samples/demo-tally-items-masters.xml`, `demo-tally-items-daybook.xml` | invented samples | 2 |
| `client/src/lib/general-accounting/tally-xml.js` | the reader: stock items, groups, units, inventory, header, GST on lines and ledger masters; the upload bodies | 2, 3, 10 |
| `server/src/ga-mig-item-match.js` | PURE: item side, words, numbers, codes, board size, proposals | 4 |
| `server/src/ga-mig-items.js` | the items import, its choices and unchecked rule, the parties' choices, the additions list and results | 5, 6 |
| `server/src/ga-mig-orders.js` | the orders import: grouping, checks, commit, pre-closures, the pending reconciliation | 10, 15 |
| `server/src/ga-mig-forms.js` | PURE: a staged row → a bill form; the accounts comparison | 11 |
| `server/src/erp-additions.js`, `scripts/erp-additions-load.mjs` | the ERP-side additions loader | 9 |
| `client/src/components/general-accounting/intake/MigrationItems.jsx` | Migration › Items: items, parties, additions | 8 |
| `client/src/lib/general-accounting/itemMap.js` | PURE: the screen's rows, their order and its moves | 8 |
| `~/.local/share/ci-erp/ga-real-books-loader/*` (outside the repository) | step 0, the new steps, the rebuild | 17, 18 |

Modified:
- server: `ga-migration.js`, `ga-sales-orders.js`, `ga-arap-build.js`, `ga-arap.js`, `ga-trade-rows.js`, `ga-trade-masters.js`,
  `ga-search.js`, `ga-gst-docs.js`, `ga-compliance-gst.js`, `routes/ga-intake.js`, `routes/masters.js`, `db.js`, `ga-errors.js`;
- client: `tables.js`, `keys.js`, `MigrationStart.jsx`, `MigrationImport.jsx`, `pages/general-accounting/Migration.jsx`;
- and the pins named in each task.

### Routes added

| Route | Cap | Task |
|---|---|---|
| `GET /general-accounting/migration/items?book=&show=` | view | 5 |
| `PUT /general-accounting/migration/items/choice` · `POST …/migration/items/confirm` | import | 5 |
| `GET /general-accounting/migration/additions?book=` | view | 5 |
| `POST /general-accounting/migration/additions/results` | import | 5 |
| `PUT /general-accounting/migration/parties/choice` | import | 6 |

The `items` and `orders` imports use the existing import routes (upload, mapping, check, commit, view, discard). Their commit needs
`import` only; the Approver rule stays for `vouchers` (`ga-intake.js:219–221`).

### The invented dataset (shared by the samples and the fixture)

**Company.** `Demo Cartons Co (Demo)`, state 03. Every GSTIN below is built with `gaGstinCheckChar` from the PAN shown.

**Parties** (ledgers in the masters sample):

| Ledger | Group | PAN | State |
|---|---|---|---|
| `Orchid Pharma (Demo)` | Sundry Debtors | `AABCO5678F` | 03 |
| `Orchid Pharma HP (Demo)` | Sundry Debtors | `AABCO5678F` | 02 (the sibling) |
| `Lotus Foods (Demo)` | `FMCG Debtors (Demo)`, under Sundry Debtors | `AACCL9012G` | 07 |
| `Kraft Boards (Demo)` | Sundry Creditors | `AADCK3456H` | 03 |
| `City Transport (Demo)` | Sundry Creditors | `AAECT7890J` | 03 |

**Other ledgers** (the masters sample; the Day Book sample carries again, as dependent masters, every ledger its vouchers use,
`Freight Inward (Demo)`'s GST settings included, R22):
- `CGST`, `SGST` and `IGST` under Duties & Taxes, each with `GSTDUTYHEAD` and no direction in its name;
- `Sales Local (Demo)` and `Sales Interstate (Demo)`;
- `Purchase Local (Demo)`;
- `Freight Inward (Demo)`, with ledger GST settings: applicable, IGST 18, SAC `996511`, Taxable;
- `Round Off`;
- `Demo Bank (Demo)`.

**Units** (Day Book sample):
- `NOS` (`REPORTINGUQCNAME` `NOS-NUMBERS`);
- `KGS` (`KGS-KILOGRAMS`);
- `SHT` (no UQC).

**Stock groups:**
- `Finished Goods (Demo)`: HSN `48192090`, IGST 18.
- `Boards (Demo)`: HSN `48109200`, IGST 12.
- `Inks (Demo)`: HSN `32151990`, IGST 18.
- `Services (Demo)`.

**Stock items:** GUIDs `demo-item-0001`…`0008`.
1. `OC-101 Amoxy 500 Carton (Demo)` (alias `Amoxy 500 Ctn`).
2. `Cefix 200 mg 10x10 Carton (Demo)`.
3. `Para 650 Strip Carton (Demo)`.
4. `Lotus Biscuit Tray (Demo)`.
5. `Duplex Board 300 GSM 23x36 (Demo)` (KGS, alternate SHT).
6. `Process Ink Cyan (Demo)` (KGS).
7. `Freight Charges (Demo)` (Services).
8. `Unused Old Carton (Demo)`, which no voucher uses.

**ERP rows the fixture inserts** (SQL, "(Demo)" names):
- customer `Orchid Pharma (Demo)`, with the state-03 GSTIN;
- vendor `Kraft Boards (Demo)`, with its GSTIN;
- Orchid's products:
  - `OC-101` "Amoxy 500 carton";
  - `OC-102` "Cefix 200mg 10x10 carton";
  - `OC-103` "Para 500 strip carton";
  - `OC-104` "Para 650 box".
- materials:
  - `Duplex 300 gsm 23 x 36` (board, gsm 300, sheet 23 × 36);
  - `Cyan process ink` (ink);
  - `Unspecified board (Demo)` (board, the draft placeholder).
- tool `D-77 die (Demo)` (die).

**Day Book vouchers.** All are dated in FY 2026-27, balance as Tally signs them (debit negative), and carry GST at the rates shown. The
book's own GST rules (the trade fixture's) differ on purpose, to test "rates as given".

| Id | Type | Date | Party | Contents |
|---|---|---|---|---|
| SO-1 | Sales Order | 2026-04-05 | Orchid 03 | ORDERNO and REFERENCE `PO-7001`; item 1 × 10,000 @ 2.45 and item 2 × 5,000 @ 3.10, both due `5-May-26` |
| SO-2 | Sales Order | 2026-04-10 | Orchid 03 | ORDERNO `PO-7001`; item 3 × 2,000 @ 1.80, due `30 Days`; pre-closed `500 NOS` on `20260601`, reason `Customer cut the order` |
| SO-3 | Sales Order | 2026-04-12 | Lotus | ORDERNO `LF-22`; item 4 × 1,000 @ 12.00 |
| INV-1 | Sales `CI/26-27/0001` | 2026-04-20 | Orchid 03 | item 1 × 10,000 @ 2.45 and item 2 × 3,000 @ 3.10, both on `PO-7001`; CGST/SGST 9%; ship-to block differs from bill-to (`Orchid Pharma Plant 2 (Demo)`); dispatch-from; `BASICSHIPPEDBY`, vehicle `PB10AB1234`, destination; `BASICORDERREF` `PO-7001`; `BASICDUEDATEOFPYMT` `30 Days`; IRN (64 hex), ack, QR; e-way bill `123456789012`, `1 - Road`, 12 km; New Ref = the number |
| INV-2 | Sales `CI/26-27/0002` | 2026-04-25 | Orchid HP 02 | item 1 × 1,000 @ 2.45 on ORDERNO `PO-6001` (not in the file); one line `Not Applicable`; IGST 18%; IRN |
| INV-3 | Sales `CI/26-27/0003` | 2026-05-02 | Lotus | item 4 × 607 @ 12.00 on `LF-22`; IGST 18%; a `Round Off` line |
| INV-4 | Sales `CI/26-27/0004` | 2026-05-05 | Orchid 03 | cancelled |
| PUR-1 | Purchase | 2026-04-15 | Kraft | REFERENCE `KB/889` dated `20260414`; item 5 `500.00 KGS =  1000.00 SHT` @ 62.00/KGS; item 6 × 20 KGS @ 410.00; `Freight Inward (Demo)` 1,200.00 with IGST 18 and SAC on the entry; CGST/SGST; New Ref `KB/889` |
| PUR-2 | Purchase, accounting invoice | 2026-04-18 | City Transport | REFERENCE `CT-55`; one empty `ALLINVENTORYENTRIES.LIST`; `Freight Inward (Demo)` 2,000.00 with no GST on the entry; CGST/SGST 9%; New Ref `CT-55` |
| PUR-3 | Purchase | 2026-04-22 | Kraft | REFERENCE `KB/901`; item 6 × 5 KGS @ 410.00; the party's bill is an Agst Ref `ADV-1` |
| CN-1 | Credit Note `1` | 2026-05-10 | Orchid 03 | item 1, value only, 1,000.00; CGST/SGST 9%; Agst Ref `CI/26-27/0001`; IRN |
| DN-1 | Debit Note `1` | 2026-05-12 | Kraft | item 6 × 2 KGS @ 410.00; CGST/SGST 9%; Agst Ref `KB/889` |
| RC-1 | Receipt | 2026-05-20 | Orchid 03 | Agst Ref `CI/26-27/0001`, through `Demo Bank (Demo)` |
| PY-1 | Payment | 2026-05-21 | Kraft | Agst Ref `KB/889`, through `Demo Bank (Demo)` |

Expected proposals (Task 4):
- item 1: confident, by code;
- item 2: confident, by words and numbers;
- item 3: doubtful;
- item 4: none (Lotus has no ERP customer);
- item 5: confident, by GSM and size;
- item 6: confident, by words;
- item 7: ledger lines;
- item 8: not listed.

---

## Phase A — The file and the foundation

### Task 1: The migration, its replay, the lists, the pins and the test boot

**Files:**
- Create: `supabase/migrations/20261127120000_ga_tally_items.sql`.
- Modify:
  - `server/src/db.js`: one replay line after `20261123120000_ga_trade.sql`, with a comment naming this design.
  - `client/src/lib/general-accounting/tables.js`: `GA_SLICE_TABLES` gains `ga_import_items` and `ga_import_orders`, under a comment
    naming the file.
  - `server/src/ga-errors.js`: `GA_BOOK_FKS` gains the new composite FKs; named checks and uniques are mapped as the tables above it do.
- Modify the pins:
  - `server/src/ga-wiring.test.js`: replayed 13 → 14, created 51 → 53, and `13 + 29 + 51` → `13 + 29 + 53`.
  - `server/src/ga-migration-pins.test.js` and `server/src/ga-foundation.test.js`: their migration lists.
  - `server/src/ga-pg-schema.test.js`: 93 → 95, and the date-column count 31 → 33, with its comment.
- Create: `server/src/ga-pg-tally-fixtures.js`, `server/src/ga-tally-items-migration.test.js`, `server/src/ga-pg-tally-items-schema.test.js`.

**The schema:**

| Change | Detail |
|---|---|
| `ga_imports` | `ga_imports_purpose_check` dropped `IF EXISTS` and added again with `'items'` and `'orders'` |
| `ga_import_items` (new) | `id`, `book_id`, `import_id` (referenced as `ga_import_masters.import_id` is), `row_no` (≥1), `kind` (`'stock_item'`,`'stock_group'`,`'unit'`), `source_key` (btrim ≠ '', ≤100; the GUID, else `name:` + normalised name), `name` (≤200), `parent_name` (≤200), `details` JSONB object, `usage` JSONB object (DEFAULT `'{}'`), `status` (`'ok'`,`'error'`,`'skipped'`,`'imported'`), `problems` JSONB array, `created_by_id`, `created_by`, `created_at`. Indexes `(import_id, status)` and `(book_id, kind, source_key)` |
| `ga_import_orders` (new) | `id`, `book_id`, `import_id`, `row_no`, `source_key` (≤200; normalised party name, `|`, normalised order number), `party_name` (≤200), `order_no` (btrim ≠ '', ≤60), `order_date` (date TEXT), `due_date` (date TEXT, nullable), `our_ref` (≤100), `narration` (≤2000), `entries` JSONB array, `lines` JSONB array, `status` (`'ok'`,`'error'`,`'duplicate'`,`'skipped'`,`'imported'`), `problems` JSONB array, `order_id` (FK `ga_import_orders_order_book_fk` `(order_id, book_id)` → `ga_sales_orders (id, book_id)`), `created_by_id`, `created_by`, `created_at`. Indexes `(import_id, status)` and `(book_id, source_key)` |
| `ga_import_vouchers` | `+ inventory JSONB NOT NULL DEFAULT '[]'` (array), `+ header JSONB` (object when not null), `+ came_as TEXT` (`'form'`,`'voucher'`) |
| `ga_import_maps` | The kind check widened to `'item'` and `'party'`. New columns: `target_item_source` (`'product'`,`'material'`,`'tool'`), `target_item_id INTEGER`, `target_party_type` (`'customer'`,`'vendor'`), `target_party_id INTEGER`, `decision` (`'match'`,`'add'`,`'ledger_lines'`,`'unlinked'`), `checked BOOLEAN NOT NULL DEFAULT true`, `checked_by_id`, `checked_by`, `checked_at TIMESTAMPTZ`, `reason` (≤300). `ga_import_maps_one_target` is dropped and added again: the three old kinds keep their one target with `decision` NULL; `item` and `party` need a `decision`; a `match` needs its own target; an `add` may carry one (filled when the loader's result comes back); `ledger_lines` and `unlinked` carry none; an item never takes a party target, and a party never an item target |
| `ga_sales_orders` | `+ source_type` (`'tally'`,`'sheet'`), `+ source_key` (≤200), `+ source_entries JSONB` (array), `+ source_fingerprint` (≤64). Unique index `ga_sales_orders_one_source` ON `(book_id, source_type, source_key) WHERE source_key IS NOT NULL AND status <> 'cancelled'` |
| Guards | `ga_no_truncate` on the two new tables |

The kind check is named as `ga_intake.sql` declares it (Postgres's default is `ga_import_maps_kind_check`). Drop it under that name.

**Interfaces:** `gaTallyBoot(label)` in `ga-pg-tally-fixtures.js` builds on `gaTradeBoot(label, { settings: true })` and returns its answer
plus `{ TALLY, upload, commitAll, viewOf }`:
- **Setup.** It inserts the dataset's ERP rows (above) by SQL and answers their ids as `TALLY.erp`. It takes the tax roles off CI's six
  GST ledgers and makes them inactive, so the sample's single ledgers become CI's (Task 7 splits them).
- `upload(purpose, file, who = 'acct') -> importId`: reads `docs/ga-samples/<file>` with `gaReadTallyXml` and POSTs
  `gaTallyUploadBody({ bookId: CI, read, purpose, fileName: file })`.
- `commitAll(importId, who = 'md') -> { committed, failed }`: repeats POST `…/commit` until `remaining` is 0, as `MigrationImport.jsx`
  does.
- `viewOf(importId)`: GET `…/imports/:id`.

- [ ] **Step 1: Write the failing tests.**

```js
// ga-tally-items-migration.test.js: the file's shape, as ga-trade-migration.test.js pins its own
test('the tally-items migration: house header, short lock, idempotent DDL, no data, never applied remotely', () => {
  assert.match(sql, /set local lock_timeout = '1s';/); assert.match(sql, /NOT applied to any remote database/);
  assert.doesNotMatch(sql, /\b(INSERT INTO|UPDATE \w+ SET|DELETE FROM)\b/i); assert.doesNotMatch(sql, /CREATE TABLE (?!IF NOT EXISTS)/i);
});
test('two tables, the new columns, the widened kinds and purposes', () => {
  assert.deepEqual(tablesOf(sql), ['ga_import_items', 'ga_import_orders']);
  for (const c of ['ga_import_vouchers ADD COLUMN IF NOT EXISTS inventory', 'ga_import_maps ADD COLUMN IF NOT EXISTS decision',
    'ga_import_maps ADD COLUMN IF NOT EXISTS checked', 'ga_sales_orders ADD COLUMN IF NOT EXISTS source_key']) assert.ok(sql.includes(c), c);
  assert.match(sql, /'items',\s*'orders'/);
});
// ga-pg-tally-items-schema.test.js (gaTallyBoot('tally-schema'))
test('the map refuses an item match without a target, a party target on an item, and keeps the old kinds working', gate, async () => {
  await assert.rejects(h.db.q(`INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision) VALUES ($1,'item','x','g1','match')`, [CI]));
  await assert.rejects(h.db.q(`INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision, target_party_type, target_party_id)
    VALUES ($1,'item','x','g2','match','customer',1)`, [CI]));
  await h.db.q(`INSERT INTO ga_import_maps (book_id, kind, source_name, source_key, decision) VALUES ($1,'item','x','g3','add')`, [CI]);
});
test('one live Tally source per order; a cancelled one frees it; no truncate', gate, async () => { /* two inserts, the second refused */ });
```

- [ ] **Step 2: Run** `node --test src/ga-tally-items-migration.test.js src/ga-wiring.test.js src/ga-migration-pins.test.js src/ga-foundation.test.js`.
  Expected: FAIL (no migration; the pins still count 13 and 51).
- [ ] **Step 3: Write** the migration, the replay line, the list entries, the error map and the pin numbers; then the fixture, modelled on
  `ga-pg-trade-fixtures.js`.
- [ ] **Step 4: Run** the four pure files above, then `ga-pg-tally-items-schema.test.js` and `ga-pg-schema.test.js`. Expected: PASS.

### Task 2: The samples and the reader

**Files:**
- Create: `docs/ga-samples/demo-tally-items-masters.xml` and `docs/ga-samples/demo-tally-items-daybook.xml` (the dataset; the Day Book file
  carries its dependent masters as Tally exports them).
- Modify: `client/src/lib/general-accounting/tally-xml.js`, `docs/ga-samples/README.md`.
- Test: `server/src/ga-tally-items-reader.test.js`.

**Interfaces (Produces):**
- **The read result** gains `stock_items`, `stock_groups` and `units`.
  - `STOCKITEM`, `STOCKGROUP` and `UNIT` leave `GA_TALLY_COUNTED`.
  - `GA_TALLY_LIMITS` gains `stock_items: 20000, stock_groups: 5000, units: 2000, inventory: 500` (per voucher).
- **`gaTallyStockItemOf(n, rowNo)`** → `{ row_no, guid, name, aliases, parent, category, base_unit, description, hsn, gst_rate,
  taxability, problems, notes }`:
  - `name`: the `NAME` attribute, else the first `LANGUAGENAME.LIST/NAME.LIST/NAME`. `aliases` are the other names.
  - `hsn`: from the latest `HSNDETAILS.LIST` (by `APPLICABLEFROM`) that has an `HSNCODE`.
  - `gst_rate`: the IGST `GSTRATE` of the latest `GSTDETAILS.LIST`'s `STATEWISEDETAILS.LIST/RATEDETAILS.LIST`, as a number or null.
    `taxability` comes from the same block.
- **`gaTallyStockGroupOf(n, rowNo)`** → `{ row_no, guid, name, parent, base_unit, hsn, gst_rate, taxability }`.
- **`gaTallyUnitOf(n, rowNo)`** → `{ row_no, guid, name, decimals, uqc }`. `uqc` is the three letters before `-` in the latest
  `REPORTINGUQCDETAILS.LIST/REPORTINGUQCNAME`, else in `GSTREPUOM`. Anything else gives null and a note.
- **`gaTallyQty(raw)`** → `{ qty_e3, unit, alternate: { qty_e3, unit } | null } | null`. It reads `' 5000 NOS'`, `'5,000.000 Nos'` and
  `'500.00 KGS =  1000.00 SHT'`. More than three decimals → null.
- **`gaTallyRate(raw)`** → `{ rate, per, rounded } | null`. `'2.45/NOS'` gives `{ rate: '2.45', per: 'NOS', rounded: false }`. More than
  four decimals is rounded half away from zero, with `rounded: true`.
- **`gaTallyDueText(raw, fromDate)`** → `'YYYY-MM-DD' | null`. It reads `'30 Days'` (from `fromDate`), `'5-Dec-26'`, `'15-Jan-2027'` and
  `'20270115'`.
- **The voucher record** gains:
  - `inventory: [{ item_name, descriptions, hsn, taxability, gst: { igst, cgst, sgst, cess }, qty_e3, unit, actual_qty_e3, alternate,
    rate, rate_per, amount_line, packages, order, more_orders, problems }]`.
    - `amount_line` is the index in `lines` of the entry's `ACCOUNTINGALLOCATIONS.LIST` line, so its paise are the balanced figure.
    - `order` is `{ no, due_date, preclosure_qty_e3, preclosure_date, closure_reason } | null`, from the first
      `BATCHALLOCATIONS.LIST`. `Not Applicable` (any case) or a blank ORDERNO gives null.
    - An entry with no stock item name and no amount is dropped (Review Focus 5).
  - Each allocation line gains `inv` (its inventory index).
  - A ledger entry carrying `RATEDETAILS.LIST`, `GSTHSNNAME` or `GSTOVRDNTAXABILITY` gains
    `gst: { igst, cgst, sgst, cess, taxability, hsn_sac, from: 'entry' }`.
  - `header: { bill_to, ship_to, dispatch_from, shipped_by, vehicle_no, destination, buyer_order_no, buyer_order_date, lr_no, lr_date,
    delivery_terms, payment_due, irn, ewb }`:
    - The three blocks follow R23; each is `{ name, lines, place, state, pin, gstin }`.
    - `buyer_order_date` is the first `INVOICEORDERLIST.LIST/BASICORDERDATE`.
    - `irn`: `{ irn, ack_no, ack_date, signed_qr, cancelled, cancel_date, cancel_reason, cancel_code } | null`.
    - `ewb`: `[{ number, date, valid_upto, cancelled, mode, vehicle_no, vehicle_type, transporter_id, distance_km, from_place, from_pin,
      to_place, to_pin }]`, with `mode` per R25 and `TRANSPORTDETAILS.LIST` inside.
- **`gaTallyLedgerOf`** gains `gst: { applicable, rate, taxability, hsn_sac, type_of_supply } | null`, from `GSTAPPLICABLE`, the latest
  `GSTDETAILS.LIST`, `HSNDETAILS.LIST` and `GSTTYPEOFSUPPLY`.

- [ ] **Step 1: Write the failing tests.** Each test reads a sample through `gaReadTallyXml`.
  - `the items sample reads 8 stock items, 4 groups and 3 units`:
    - item 1's alias is `Amoxy 500 Ctn`;
    - `Boards (Demo)`'s HSN is `48109200` and its rate 12;
    - `NOS`'s UQC is `NOS`, and `SHT`'s is null, with a note.
  - `quantities, rates and due dates as Tally writes them`, table-driven:
    - `gaTallyQty(' 5000 NOS')` → `{ qty_e3: 5000000, unit: 'NOS', alternate: null }`;
    - `'500.00 KGS =  1000.00 SHT'` → alternate `{ qty_e3: 1000000, unit: 'SHT' }`;
    - `'1.2345 NOS'` → null;
    - `gaTallyRate('2.45678/NOS')` → `{ rate: '2.4568', per: 'NOS', rounded: true }`;
    - `gaTallyDueText('30 Days', '2026-04-20')` → `'2026-05-20'`; `'5-Dec-26'` → `'2026-12-05'`; `'15-Jan-2027'` and `'20270115'` →
      `'2027-01-15'`; `'soon'` → null.
  - `INV-1's item lines keep the item, text, HSN, rates, quantity, packages and PO-7001`. Each one's `amount_line` points at a
    `lines` entry with `inv` set back to it.
  - `INV-1's header: bill-to and ship-to differ, dispatch-from, vehicle, transporter, IRN with ack and QR, one e-way bill by road at 12 km`.
  - `PUR-2's empty inventory entry is dropped; INV-2's "Not Applicable" line has no order`.
  - `PUR-1's freight carries its GST from the entry; the masters' freight ledger carries its GST settings`.
  - `SO-2's line carries its pre-closure: 500 NOS on 2026-06-01 with its reason`.
  - `the two existing samples read as before`: their counts are unchanged and their stock arrays empty.
  - `the new Day Book sample read in pieces of 1 to 1,000 characters gives the same result`, the way the existing streaming test is
    written.
- [ ] **Step 2: Run** `node --test src/ga-tally-items-reader.test.js src/ga-migration.test.js`. Expected: FAIL (the samples and the
  readers are missing).
- [ ] **Step 3: Write** the two samples, then implement the readers above. Tally's GSTINs in the samples are built from the PANs with
  `gaGstinCheckChar`, and the README lists both files.
- [ ] **Step 4: Run** the same command. Expected: PASS, and `ga-migration.test.js` unchanged.

### Task 3: The upload bodies, the staging and the purposes

**Files:**
- Modify:
  - `client/src/lib/general-accounting/tally-xml.js`: `gaTallyUploadBody`.
  - `server/src/ga-migration.js`:
    - `GA_PURPOSES`, `GA_MIG_MAX`, `gaMigCleanUpload`, `gaMigCreateImport` and `gaVoucherRowOf`;
    - every purpose branch;
    - `gaMigView`'s 404 for an unknown purpose.
- Test: `server/src/ga-migration.test.js` (pure) and `server/src/ga-pg-tally-items.test.js` (`gaTallyBoot('tally-items')`).

**Interfaces:**
- **`gaTallyUploadBody({ bookId, read, purpose, fileName })`:**
  - `'items'` adds `stock_items`, `stock_groups` and `units`. Each stock item carries `usage: { sales, purchase, credit_note,
    debit_note, orders, parties: [{ name, side: 'sales'|'purchase', lines }] }`, counted from `read.vouchers` that aren't cancelled,
    optional or deleted (R21).
  - `'vouchers'` adds, on each voucher, `inventory`, `header`, and every line's `inv` and `gst`. A line with no `gst` takes its ledger's
    `gst` from `read.ledgers` as `{ ...gst, from: 'ledger' }` (R22).
- **`GA_PURPOSES = ['masters', 'vouchers', 'items']`.** Task 10 adds `'orders'`.
  - New helper: `gaMigPurpose(imp) -> 'masters'|'vouchers'|'items'|'orders'`.
  - Every binary branch becomes a switch with a case for each purpose: `ga-migration.js` lines 393, 1161, 1208, 1415, 1493, 1623, 1769
    and 1780, and `tally-xml.js:650`.
- **`GA_MIG_MAX`** gains `stock_items: 20000, stock_groups: 5000, units: 2000, inventory: 500`.
- **Cleaning:**
  - `gaCleanItemRows(input) -> rows` cleans the `ga_import_items` rows.
  - `gaCleanInventory(raw) -> entries` and `gaCleanHeader(raw) -> header | null` cap text: names ≤200, address lines ≤100 each (six at
    most), IRN ≤64, QR ≤4000.
- **Staging.** `gaMigCreateImport` stages:
  - an `'items'` upload into `ga_import_items`, with `source_key` = the GUID, else `name:` + `gaNormName(name)`;
  - a `'vouchers'` upload's `inventory` and `header` into their columns.
- **`gaVoucherRowOf(r)`** also returns `inventory`, `header` and `came_as`.
- **Items checks.** The items purpose's `gaMigRevalidate` runs `gaMigCheckItem` (Task 5), which this task stubs as `ok`.

- [ ] **Step 1: Write the failing tests.**
  - Pure:
    - `the items body carries each item's use and the parties it was sold to`: item 1 has sales 2 and orders 1, with Orchid 03 and
      Orchid HP in its parties; item 8 has no use.
    - `a vouchers body carries inventory, header, and the ledger master's GST on PUR-2's freight line`.
    - `masters, vouchers and items clean; any other purpose is refused`.
    - `501 inventory entries on one voucher is a FILE problem`.
  - Pg:
    - `an items import stages 8 items, 4 groups and 3 units with their use`.
    - `a vouchers import stages inventory and header`.
    - `committing a vouchers import still posts exactly today's accounts-only lines`: the forms come in Task 13, so this pins that
      nothing moved meanwhile. Compare each posted voucher's lines with its row's plan.
- [ ] **Step 2: Run** `node --test src/ga-migration.test.js` and the pg file. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** both files, plus `ga-pg-migration.test.js`. Expected: PASS.

## Phase B — Items, parties and the GST split

### Task 4: Item proposals — `server/src/ga-mig-item-match.js` (PURE)

**Files:** Create `server/src/ga-mig-item-match.js`. Test: `server/src/ga-mig-item-match.test.js`.

**Interfaces (Produces):**
- `gaItemSideOf(usage) -> 'product' | 'material'`: product when `usage.sales + usage.orders + usage.credit_note > 0`, else material (R2).
- `gaItemWords(name) -> string[]`: lower-cased words, without a short stop list the builder keeps in the module (carton, ctn, box, pack,
  of, the, and, for, with, x, and single letters).
- `gaItemNumbers(name) -> string[]`: every number as written. `'Cefix 200 mg 10x10'` → `['200','10','10']`; `'23x36'` → `['23','36']`.
- `gaItemCodesIn(texts) -> string[]`: upper-cased tokens holding both a letter and a digit (`OC-101`, `KB889`).
- `gaBoardSpecOf(name) -> { gsm, w, h } | null`: a number followed by `gsm`, and an `<n> x <m>` size, in either order. `w ≤ h`
  (normalised).
- `gaServiceItem({ group, unit }) -> boolean`: the group's or unit's words include service, freight, charge(s), labour, transport or
  cartage.
- `gaProposeItem(item, candidates) -> { grade: 'confident'|'doubtful'|'none', decision, best, candidates, reason }`:
  - Inputs: `item` is `{ name, aliases, group, unit, side }`. Each candidate is
    `{ source, id, code, name, party_item_code, kind, customer_id, gsm, sheet_w, sheet_h }`.
  - The evidence, in this order (§8.5):
    1. **A code.** A code from `gaItemCodesIn([name, ...aliases])` equal to a candidate's `code` or `party_item_code` is confident,
       reason `the same code <code>`. Two candidates with that code are doubtful.
    2. **A board.** A material-side board whose `gaBoardSpecOf` equals the candidate's `gsm` and sheet is confident, reason
       `the same GSM and size`.
    3. **Words.** The Jaccard overlap of `gaItemWords`, halved when the two names' numbers differ as multisets.
       - Confident when the best is ≥ 0.6, its numbers are equal, and the next best is at least 0.15 lower.
       - Doubtful when the best is ≥ 0.3, or two candidates are within 0.15 of each other.
       - None otherwise.
  - The answer keeps up to five candidates, best first, each with its `score` and `reason`.
  - `decision`: `'match'` for a confident match, else null. A service item gets `{ grade: 'confident', decision: 'ledger_lines',
    reason: 'a service in Tally' }` with no candidates.
- `gaProposeItems(items, erp, { partyCustomer }) -> Map<source_key, proposal>`:
  - `erp` is `{ products, materials, tools }`. `partyCustomer(name) -> customer id | null` is primary-aware (Task 6).
  - Candidates follow R2: the products of the customers of the item's parties (their union), else all products; materials then tools
    for bought items.
- `gaDraftCustomerOf(usage, partyCustomer) -> { party, customer_id }`: the party with the most sales and order lines (ties: first by
  name) and its ERP customer, or null (call 17).

- [ ] **Step 1: Write the failing tests** on the dataset's ERP rows:
  - `item 1 is confident by the code OC-101`
  - `item 2 is confident by words and numbers`
  - `item 3 is doubtful: OC-103 shares words but not 650, OC-104 shares 650 but fewer words`
  - `item 4 is none: against all products, nothing comes close`
  - `item 5 is confident by GSM and size`
  - `item 6 is confident by words`
  - `item 7 is a service: ledger lines`
  - `a code two products share is doubtful, naming both`
  - `gaBoardSpecOf reads "300 GSM 23x36" and "23 x 36 300gsm", and gives null for "300 GSM"`
  - `the draft customer is the party with more lines`
- [ ] **Step 2: Run** `node --test src/ga-mig-item-match.test.js`. Expected: FAIL (no module).
- [ ] **Step 3: Implement** the module (no I/O, no imports beyond `gaNormName`).
- [ ] **Step 4: Run** the same command. Expected: PASS.

### Task 5: The items import: checks, the Items view, choices, unchecked choices, the additions list and its results

**Files:**
- Create: `server/src/ga-mig-items.js`.
- Modify:
  - `server/src/ga-migration.js`: the `'items'` cases call into it.
  - `server/src/routes/ga-intake.js`: five routes.
  - `server/src/ga-trade-masters.js`: `GA_ERP_MATERIAL_CATEGORIES` gains `'trading'` (§8.8).
- Test: `server/src/ga-mig-items.test.js` (pure) and `server/src/ga-pg-tally-items.test.js`.

**Interfaces (Produces):**
- `gaMigUseUnchecked() -> boolean` (R1).
- `gaMigCheckItem(row, ctx) -> { status, problems }`:
  - errors: `NO_NAME`, and `DUP_IN_FILE` (a second row with the same GUID);
  - warnings: `UNIT_UNKNOWN` and `PARENT_UNKNOWN`.
- `gaMigItemChoicesOf(rd, bookId, kind = 'item') -> Map<source_key, { decision, target, checked, reason, checked_by, checked_at }>`.
  `target` is `{ source, id }` (item), `{ party_type, party_id }` (party) or null.
- `gaMigItemTarget(choice, { useUnchecked }) -> { source, id } | 'ledger_lines' | null`. Tasks 10, 11 and 13 read item choices only
  through it:
  - a `match`, or an `add` that has its target, gives the target, provided it's checked or `useUnchecked`;
  - `ledger_lines` gives `'ledger_lines'`;
  - anything else gives null.
- `gaMigUncheckedChoice(proposal) -> { decision, reason }` (PURE, R4).
- `gaMigItemKeysOf(rd, bookId) -> Map<normName, source_key>` (R28). Tasks 10, 11 and 13 use it.
- `gaMigWriteUnchecked(qc, oc, imp, actor) -> { items, parties }`:
  - `gaMigCommitDone` calls it once, when an items import has no pending rows left and `gaMigUseUnchecked()`.
  - It writes R4's choices with `checked = false` and the proposal's `reason`, reading the ERP lists once.
- `gaMigItemsView(rd, bookId, { show = 'used' }) -> { counts, rows, parties }`:
  - The rows come from the book's newest items import that isn't discarded. `show: 'all'` adds the unused items.
  - Each row is `{ source_key, name, aliases, group, unit, hsn, gst_rate, used, parties, choice, proposal }`.
  - Order (`gaMigItemOrder`, PURE): unchecked or undecided doubtful, then none, then confident; then checked. Within each, most lines
    first.
  - `counts` is `{ doubtful, none, confident, unchecked, checked, total }`. `parties` comes from Task 6.
- `gaMigSaveItemChoice(qc, oc, { book_id, source_key, decision, item_source, item_id }, actor) -> { choice, warnings, takes_effect,
  posted_lines }`:
  - A `match` needs `gaErpItemExists`; otherwise it's 400 `GA_BAD_INPUT`. The other side's item (a material for a sold item) warns
    `item_side`.
  - It upserts with `checked = true` and `checked_by_id`/`checked_by`/`checked_at`, and audits `'import_map'` `'item_choice'` with
    before and after.
  - `posted_lines` counts posted lines of Tally-imported vouchers in the book that name the old target. `takes_effect` is `'rebuild'`
    when that count is above 0, else `'now'`.
- `gaMigConfirmConfident(qc, oc, { book_id, keys = null }, actor) -> { confirmed }`:
  - Without keys: every unchecked `match` whose proposal is still confident for the same target is checked.
  - With keys: those choices are checked as they stand.
  - One audit row is written.
- `gaMigAdditions(rd, bookId) -> { book_id, made_at, rows }` (R19). Each row is `{ key, kind, checked, name, gstin, state_code, segment,
  customer_key, customer_id, party_item_code, product_type, category, unit, hsn, erp_id }`:
  - **Parties with an `add` choice.** A debtor's ledger is a customer, a creditor's a vendor. A customer's segment is `fmcg` when a group
    in its Tally group path says FMCG, else `pharma` (call 7).
  - **Items with an `add` choice.**
    - A sold item is a product, placed under the customer from `gaDraftCustomerOf` (an ERP id when linked, else the key of that party's
      own `add` row). Its `product_type` comes from the group's words: label, shipper (`shipper_label`), leaflet, else `carton`.
    - A bought item is a material. Its `category` comes from the group's words: board, ink, foil, adhesive, laminate, trading, else
      `other` (call 8).
    - Each carries the item's `unit` and `hsn`.
  - `erp_id` is the target once results came back, else null.
- `gaMigTakeAdditionResults(qc, oc, { book_id, results }, actor) -> { taken, unknown }`:
  - Each `add` choice named by a result gets its target, keeping `decision` and `checked`.
  - A party's GA ledger is linked (`party_type`, `party_id`) when it has no link.
  - One audit row is written.
- **Routes:**
  - `GET /general-accounting/migration/items` (view);
  - `PUT …/migration/items/choice` and `POST …/migration/items/confirm` (import);
  - `GET …/migration/additions` (view; `?download=1` answers it as an attachment, `erp-additions-<book code>.json`);
  - `POST …/migration/additions/results` (import).

  Run `mint-routes-join-once.test.js`, and add a new POST to `MINTING_POSTS` only if that test says it mints.

- [ ] **Step 1: Write the failing tests.**
  - Pure:
    - `the unchecked rule: a confident match is match, a service ledger lines, the rest add`
    - `the view's order: unchecked doubtful, none, confident, then checked, most lines first`
    - `an addition's segment, product type and category come from the Tally group's words`
    - `the material categories include trading`
  - Pg (the masters sample committed first):
    - `the items view lists 7 used items, item 3 first, each with its proposal's reason`
    - `with GA_MIG_UNCHECKED=use the commit writes unchecked choices: items 1, 2, 5 and 6 match, item 7 ledger lines, items 3 and 4
      add; Lotus gets an unchecked party add; without it nothing is written`. Set `process.env.GA_MIG_UNCHECKED` and delete it after;
      the harness serves the app in the test's process.
    - `saving a choice checks it with who and when, and audits before and after; a viewer is refused`
    - `confirming the confident ones checks items 1, 2, 5 and 6 only`
    - `the additions list: Lotus as an fmcg customer, item 4 as a draft under Lotus's key, item 3 as a draft under Orchid; unchecked
      rows say so`
    - `taking results back fills the targets and links Lotus's ledger`
    - Review Focus 1: `an items import with item 2 renamed (same GUID) keeps its choice, and the view shows the new name`
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** both files, plus `ga-pg-migration.test.js`. Expected: PASS.

### Task 6: Parties: remembered choices, the two new ways out, siblings

**Files:**
- Modify `server/src/ga-migration.js`:
  - `gaMigCleanMapping`: parties also accept `{ action: 'add' }` and `{ action: 'ledger_lines' }`.
  - `gaMigSaveMapping`: remembers each party choice as kind `'party'`, `checked = true`.
  - `gaMigMasterMapping`: proposes a remembered party choice before today's GSTIN/name match, and marks each with `checked` and
    `remembered`.
  - `gaMigCommitMaster`:
    - remembers a link it made from an untouched proposal as `match`, `checked = false`, reason `the same GSTIN` or `the same name`;
    - leaves the ledger unlinked for `add`, `ledger_lines` and `unlinked`.
- Modify `server/src/ga-mig-items.js`: parties' choices and siblings. Modify `server/src/routes/ga-intake.js`: one route.
- Test: `server/src/ga-migration.test.js` and `server/src/ga-pg-tally-items.test.js`.

**Interfaces (Produces):**
- `gaMigSiblingsOf(ledgers) -> Map<ledgerKey, primaryKey>` (PURE, call 16):
  - Party ledgers that share a PAN (GSTIN characters 3–12, else the PAN field) are siblings.
  - The primary is the one linked to an ERP customer, else the one in the book's state, else the first by name. The siblings stay
    unlinked (`ga_ledgers_party_key`).
- `gaMigPartyCustomer(ctx) -> (tallyName) => customerId | null`: a sibling answers its primary's customer. Task 4's `partyCustomer`.
- The Items view's `parties` is `[{ key, name, side, used_lines, link, choice, sibling_of, proposal }]`:
  - only parties used on item documents;
  - unchecked or undecided first.
- `gaMigSavePartyChoice(qc, oc, { book_id, key, decision, party_type, party_id }, actor) -> { choice }`, route
  `PUT /general-accounting/migration/parties/choice` (import):
  - `match` links the GA ledger under today's link rules: another book's party is refused, and a party linked to another ledger is a
    409.
  - `unlinked` and `ledger_lines` clear the link.
  - `add` leaves the ledger unlinked until its result comes back.
  - It saves with `checked = true` and audits.

- [ ] **Step 1: Write the failing tests.**
  - Pure:
    - `the two Orchid ledgers are siblings; the state-03 one is primary`
    - `the master mapping proposes a remembered party choice before a GSTIN match`
    - `parties accept add and ledger_lines`
  - Pg:
    - `committing the masters sample links Orchid 03 and Kraft by proposal and remembers them unchecked with their reasons; Orchid HP
      stays unlinked as Orchid's sibling`
    - `Lotus set to add on the Items screen is remembered checked, and the additions list says checked`
    - `the parties view lists Orchid, Orchid HP (sibling), Lotus and Kraft, but not City Transport, which has no item documents`
    - `a sale to the sibling is proposed against Orchid's products`
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** both files, plus `ga-pg-migration.test.js`. Expected: PASS.

### Task 7: The GST split

**Files:**
- Modify `server/src/ga-migration.js`:
  - the new pure helpers below;
  - `gaMigCommitMaster`;
  - `gaMigContext` (`splitInputOf`);
  - `gaMigCheckVoucher` (re-pointing, before the plan is made);
  - `gaMigReconciliation` (pairs).
- Test: `server/src/ga-migration.test.js` and `server/src/ga-pg-tally-gst-split.test.js` (`gaTallyBoot('tally-split')`).

**Interfaces (Produces):**
- `gaMigDutyOfName(name) -> 'cgst'|'sgst'|'igst'|null`: the duty regex `gaRoleFromName` uses today, extracted. `gaRoleFromName` then
  calls it.
- `gaMigIsSingleGst(ledger) -> head | null` (PURE): the ledger is under Duties & Taxes (`in_duties`), `gaMigTaxRoleOf({ name })` gives no
  role, and `gaMigDutyOfName` gives a head.
- **`gaMigCommitMaster`, for a ledger that `gaMigIsSingleGst` says is single,** when the book has no active ledger with
  `input_<head>`:
  - it gives the ledger `tax_role: 'output_<head>'`;
  - it creates `Input <name>` in the same group with `input_<head>` (`gaCreateLedger`);
  - the master row gets the note `GST_SPLIT`: `<name> takes sales; Input <name> is added for purchases.`
  - A head that already has an input ledger is left alone, with no note.
- `ctx.splitInputOf: Map<ledger_id, input_ledger_id>`: each output-role ledger whose Input ledger was made by the split (found by its
  role and group).
- **`gaMigCheckVoucher`:**
  - For a `purchase`, and a `debit_note` whose party is a vendor (its ledger under a creditors group, as `gaMigMasterMapping` decides a
    vendor), each line on a ledger in `splitInputOf` is re-pointed to its Input ledger before the plan, and so before the GST row.
  - Sales, credit notes and customer debit notes keep Tally's ledger. Its output role now makes their GST row outward.
- **`gaMigReconciliation`'s `per_ledger`** shows a split pair as one row, `<name> (with Input <name>)`. Its books side is the sum of
  both.

- [ ] **Step 1: Write the failing tests.**
  - Pure:
    - `CGST under Duties & Taxes is single; Input CGST and Output CGST are not; a head whose input ledger exists isn't split`
    - `a purchase's CGST line goes to Input CGST in the plan and its GST row is inward; a sale's stays and is outward; a vendor debit
      note's goes; a customer debit note's stays and is outward`
  - Pg:
    - `committing the items masters sample gives CGST, SGST and IGST the output roles and makes the three Input ledgers with the input
      roles; a second masters import makes none`
    - `PUR-1, imported accounts-only, posts its GST on the Input ledgers and INV-1 on Tally's; the reconciliation shows CGST with Input
      CGST as one row, and it ties`
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** both files, plus `ga-pg-migration.test.js` and `ga-migration.test.js`. Expected: PASS.
  - Where an existing test imports today's masters sample into a book with no input-role ledgers, the split now adds three Input
    ledgers.
  - Update those expectations, one by one, and name each in the report. A test whose book already has input-role ledgers must not
    change.

### Task 8: Migration › Items, the checking screen

**Files:**
- Create: `client/src/components/general-accounting/intake/MigrationItems.jsx` and `client/src/lib/general-accounting/itemMap.js`.
- Modify:
  - `client/src/pages/general-accounting/Migration.jsx`: `?view=items` shows `MigrationItems`.
  - `client/src/components/general-accounting/intake/MigrationStart.jsx`: the Tally card offers "Import the items" when the read has
    stock items, and a "Check the items" link.
  - `client/src/lib/general-accounting/keys.js`: `GA_SCREEN_KEYS` rows, scope `'Migration items'`.
  - `server/src/ga-keys.test.js`: `SCOPE_FILES` gains `'Migration items'`.
- Test: `server/src/ga-mig-items-ui.test.js`.

**Interfaces:**
- `itemMap.js` (PURE):
  - `gaItemFlat(view) -> [{ kind: 'row'|'candidate', key, candidate }]`: each row followed by its candidates.
  - `gaItemMove(flat, at, key) -> index` for Up, Down, PageUp, PageDown (ten rows), Home and End.
  - `gaItemTake(flat, at) -> { source_key, decision: 'match', item_source, item_id } | null`.
  - `gaItemNextRow(flat, at) -> index`.
- **The screen** has three tabs: Items, Parties and Additions.
  - **Items:**
    - a strip of counts;
    - one row per item: the item, its group and unit, where it's used and how often, its choice (an "unchecked" chip until it's
      checked), and the proposal with its reason;
    - its candidates below it, the lit one highlighted.
    - Typing a printable key outside the search box puts it in the box. The box searches every ERP item through the item picker's
      endpoint (`GET /general-accounting/trade/items?book=&side=&scope=all&q=`), and the results become the lit row's candidates.
  - **Parties:** the parties view. Enter opens the link select, which takes its options from the view's ERP parties as `MapMasters` does.
  - **Additions:** the list, Download (`?download=1`), and "Take back the loader's results", a file input whose JSON goes to the results
    route. It shows counts by kind and by checked.
- **Keys** (scope `'Migration items'`):
  - Up/Down move through candidates and rows.
  - Enter takes the lit candidate and lights the next row; on a party it saves the link.
  - `A` adds. `L` marks ledger lines; on a party, item lines as ledger lines. `U` leaves a party unlinked.
  - `C` checks the lit row's choice as it stands.
  - Ctrl+Enter confirms every confident choice, after a dialog naming the count.
  - `1`, `2` and `3` switch tabs.
  - Esc leaves the search box, else goes back to Migration.
  - A save answering `takes_effect: 'rebuild'` says: `Saved. <n> posted lines named the old choice; they change when the copy is
    rebuilt.`

- [ ] **Step 1: Write the failing tests.**
  - Pure:
    - `↓ walks a row's candidates, then the next row; Enter takes the lit candidate and lights the next row`
    - `PageDown moves ten rows`
  - Source pins:
    - `MigrationItems.jsx binds Up, Down, Enter, A, L, U, C, Ctrl+Enter, 1, 2, 3 and Esc in scope 'Migration items'`
    - `it calls the five item routes, the parties route and the ERP item search`
    - `no localStorage, no .at(, no Object.hasOwn`
  - `ga-keys.test.js` with the new rows.
- [ ] **Step 2: Run** `node --test src/ga-mig-items-ui.test.js src/ga-keys.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement**, modelled on `LedgerList.jsx`: its lit row, the typed letters it sends to the search, and the
  `useGaHotkeys` bindings.
- [ ] **Step 4: Run** the same command and `npm run verify`. Expected: PASS.
- [ ] **Step 5: Verify in a throwaway preview.**
  - Set it up: add `.claude/launch.json` entries `ga-verify-api` and `ga-verify-client`, with `GA_DEV_DIR` under the session's
    scratchpad and ports 4944/5944. Remove them afterwards.
  - Run through the samples: import the items masters sample and the Day Book's items.
  - Then, on Migration › Items by keys only:
    - take item 3's candidate;
    - mark item 4 Add;
    - confirm the confident ones;
    - set Lotus to Add on Parties;
    - download the additions.
  - Screenshot each tab. Check the console has no errors.

## Phase C — The ERP side

### Task 9: The ERP-side additions loader

**Files:**
- Create: `server/src/erp-additions.js`, `scripts/erp-additions-load.mjs`.
- Modify: `server/src/routes/masters.js`. Extract `erpMasterInsert` and export it; the generic `POST /${table}` handler then calls it.
- Test:
  - `server/src/erp-additions.test.js` (pure, and the CLI's host guard);
  - `server/src/erp-additions-pg.test.js`, gated by `ERP_ADDITIONS_PG=1` and booting its own Postgres as `drafts-pg.test.js:47-75` does.

**Interfaces (Produces):**
- **`erpMasterInsert(oc, table, body, by) -> row`** (`masters.js`). It is moved out of the route, not changed. It does what the POST
  handler does today:
  - the `MASTERS[table]` whitelist;
  - the grain check, and the billing entities' GSTIN check;
  - a board's GST of 18 when it has none;
  - `INSERT … RETURNING *`, then `audit(table, id, 'create', null, …, by)`.

  The handler calls it with a pool-backed `oc`, so the route writes as it does now.
- **`erpHostIsLocal(url) -> boolean`** (PURE): true when the host is `localhost`, `127.0.0.1` or `::1` (R5).
- **`erpCheckAdditions(list) -> { rows, problems }`** (PURE). Each row needs a `key`, `kind` and `name`, and:
  - a product needs a `customer_id`, or a `customer_key` naming a customer row in the list;
  - a material's category is one the ERP allows: `board`, `ink`, `foil`, `adhesive`, `laminate`, `other` or `trading`;
  - a segment is `pharma` or `fmcg`.
- **`erpLoadAdditions(qc, oc, list, { live = false, by }) -> { results: [{ key, erp_id, made }], left_out: [{ key, why }] }`:**
  - Order: customers and vendors, then materials, then products.
  - Earlier rows are found again by R5's lookups.
  - With `live`:
    - unchecked rows are left out (`why: 'unchecked'`);
    - so is a product whose customer is left out (`why: 'customer left out'`).
  - A product is made by `createDraftProduct(qc, oc, { customerId, name, partyItemCode, productType, draftSource, by, note: 'From Tally
    (GA import)' })`. `draftSource` is `'tally:<GUID>'`, the GUID being the row's key after `item:`.
  - Customers, vendors and materials go through `erpMasterInsert`.
- **CLI:** `node scripts/erp-additions-load.mjs <list.json> [--apply] [--live] [--out <results.json>]`.
  - It needs `DATABASE_URL` (no default).
  - It runs `erpHostIsLocal` before connecting. A remote host without `--live` exits 2 with:
    `Refusing <host>: not a local database. Pass --live to load the checked rows there.`
  - A dry run prints counts by kind and what would be left out, never names.
  - `--apply` uses `server/src/db.js` `connect()` and one `tx()` (never `init()`). It writes the result file with mode 600, and
    prints counts.

- [ ] **Step 1: Write the failing tests.**
  - Pure:
    - `a remote DATABASE_URL is refused before connecting, without --live`: spawn the CLI with
      `postgresql://u:p@db.example.com:5432/x`. It exits 2 with the message and no connection error.
    - `localhost, 127.0.0.1 and ::1 are local`
    - `a product with no customer and a material category the ERP lacks are problems`
  - Pg:
    - `a customer (fmcg), a vendor, a board, an ink and a draft product under the new customer are made`. The product has
      `is_draft = 1`, `spec_incomplete = 1`, `draft_source = 'tally:demo-item-0004'`, and a code in the customer's series.
    - `a second run makes nothing and answers the same ids`
    - `a live run leaves the unchecked rows out, and the product under an unchecked customer`
    - `the masters route still makes a customer exactly as before`
- [ ] **Step 2: Run** `node --test src/erp-additions.test.js`, and
  `cd server && env -u DATABASE_URL ERP_ADDITIONS_PG=1 node --test --test-concurrency=1 src/erp-additions-pg.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** both, plus `npm test -w server` for the masters route's own tests. Expected: PASS.

## Phase D — Orders

### Task 10: The orders import

**Files:**
- Create: `server/src/ga-mig-orders.js`.
- Modify:
  - `server/src/ga-migration.js`: `GA_PURPOSES` gains `'orders'`, with its cases.
  - `server/src/ga-sales-orders.js`: extract `gaMakeOrder`.
  - `client/src/lib/general-accounting/tally-xml.js`: `gaTallyUploadBody` `'orders'` sends the Sales Order entries (R26) with their
    inventory and header.
- Test: `server/src/ga-mig-orders.test.js` (pure) and `server/src/ga-pg-tally-orders.test.js` (`gaTallyBoot('tally-orders')`).

**Interfaces (Produces):**
- **`gaMigOrderGroups(vouchers) -> groups`** (PURE):
  - Groups follow R6. Cancelled, optional and deleted entries are left out.
  - `source_key` = `gaNormName(party) + '|' + gaNormName(order_no)`.
  - Each group: `{ source_key, party_name, order_no, order_date, due_date, our_ref, narration, entries, lines, fingerprint }`.
    - `order_date` is the earliest entry's date, and `due_date` the earliest line's due date.
    - `our_ref` is the first entry's `REFERENCE`.
    - `narration` is the entries' narrations joined.
    - `entries` is `[{ guid, number, date }]`.
  - Each line: `{ item_name, descriptions, qty_e3, unit, rate, amount_paise, hsn, gst_rate, due_date, preclosure, entry_guid }`, in entry
    date then line order.
    - `due_date` comes from `gaTallyDueText`, counted from the entry's date.
    - `preclosure` is `{ qty_e3, date, reason } | null`.
  - The fingerprint follows R15.
- **`gaMigOrderStage(qc, oc, imp, vouchers)`:** `gaMigCreateImport` calls it for `'orders'`, and it writes the groups to
  `ga_import_orders`.
- **`gaMigCheckOrder(row, ctx) -> { status, problems }`:**
  - errors:
    - `PARTY_UNMAPPED`: the party ledger isn't in the books, or isn't receivable;
    - `ORDER_NO_LINES`;
    - `ORDER_TOO_MANY_LINES`: over 200.
  - warnings: `ORDER_LINE_NO_ITEM`, per line (R20).
  - status `'duplicate'`:
    - `ORDER_HELD` (R14);
    - `DUP_IMPORTED`: the same source and fingerprint are already in the books;
    - `ORDER_CHANGED` (R15).
- **`gaMakeOrder(qc, oc, input, actor, { source = null, confirmDuplicate = false } = {}) -> { order, warnings }`:**
  - It holds `gaCreateOrder`'s body, unchanged in what it checks.
  - `gaCreateOrder(qc, oc, input, actor)` calls it with `{ confirmDuplicate: input.confirm_duplicate === true }`.
  - With a `source`, it writes the four source columns, and its duplicate check passes over orders of the same source.
- **`gaMigCommitOrder(qc, oc, imp, rowId, actor)`:**
  - It calls `gaMakeOrder` with the party's ledger, the lines `gaMigItemTarget` gives a target, and the source.
  - It then sets R7's pre-closures on the made lines: `closed_qty`, `closed_reason`, `closed_by` (the committing user) and `closed_at`
    (the pre-closure date). Each is audited `'sales_order'` `'close'` with `{ line_id, from: 'tally' }`.
  - The row becomes `imported`, with its `order_id`.

- [ ] **Step 1: Write the failing tests.**
  - Pure:
    - `SO-1 and SO-2 are one order PO-7001 with three lines, dated 2026-04-05 and due 2026-05-05; SO-3 is LF-22`
    - `the fingerprint changes when a quantity changes`
    - `SO-2's line keeps its pre-closure`
    - `an undecided item's line is left out with ORDER_LINE_NO_ITEM; with no line left, ORDER_NO_LINES`
  - Pg (masters and items committed, with R1 on):
    - `PO-7001 comes in with three lines; line 3 is closed 500 with "Closed in Tally on 2026-06-01: Customer cut the order"; pending
      is 10,000, 5,000 and 1,500`
    - `LF-22 comes in under Lotus once Lotus's addition is taken back`. The fixture makes the ERP customer by SQL and posts the
      results.
    - `a re-run makes nothing`
    - `an order changed in Tally is ORDER_CHANGED, and nothing changes`
    - `with an own order PO-7001 for Orchid made first: ORDER_HELD, nothing made`
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** both files, plus `ga-pg-sales-orders.test.js`. Expected: PASS; `gaCreateOrder` is unchanged.

## Phase E — Documents through the form

### Task 11: The form from a staged row — `server/src/ga-mig-forms.js` (PURE)

**Files:** Create `server/src/ga-mig-forms.js`. Test: `server/src/ga-mig-forms.test.js`.

**Interfaces (Produces):**
- **`gaMigFormKindOf(voucherType, partySide) -> kind | null`** (call 11):
  - `sales` → `sales_invoice`, `credit_note` → `credit_note`, `purchase` → `purchase_bill`;
  - `debit_note` → `vendor_debit_note` for a payable party, `debit_note` for a receivable one;
  - anything else → null.
- **`gaMigFormOf(row, plan, ctx) -> { kind, form, as_in_tally, notes } | { fallback: { code, message } }`:**
  - `ctx` is:
    - `ledgerOf(key) -> { id, is_party, side, tax_role, in_duties, is_round_off, tds_tcs }`;
    - `partyChoice(name) -> 'ledger_lines' | null`;
    - `itemTarget(item_name) -> { source, id } | 'ledger_lines' | null`: `gaMigItemKeysOf`, then `gaMigItemTarget` (R28);
    - `unitUqc(unit) -> uqc | null`;
    - `splitInputOf`.
  - **The header** follows §8.8 and R23–R25:
    - `party_ledger_id`, `date`, `narration`;
    - `bill_ref`: the party line's New Ref name. `reference` is the plan's.
      - A purchase whose New Ref name differs from its `REFERENCE` keeps the New Ref name as the bill, with the note
        `bill_name_differs` (§8.8).
      - `as_in_tally.identity.reference` keeps the supplier's number on the voucher.
    - `bill_date`: a purchase's `REFERENCEDATE`;
    - `due_date`: from R24, else the New Ref's due date;
    - `bill_to`, `ship_to` and `dispatch_from` (sales), or `supplier_address` (purchases), through `gaCleanAddress`. A block it refuses is
      left out, with a note.
    - `details`: `buyer_order_no`, `buyer_order_date`, `dispatched_through`, `transporter_id`, `vehicle_no`, `transport_mode`,
      `distance_km`, `destination`, `lr_no`, `lr_date` and `delivery_terms`. On a sale, also `other_references` (Tally's
      `REFERENCE`).
  - **Item lines.** Each inventory entry becomes `{ item: { source, id }, ledger_id, description, hsn_sac, qty, unit, uqc, rate,
    amount_paise, tax_type, gst_rate, packages, _order_no, _item_key }`:
    - `ledger_id` is the entry's allocation-line ledger, and `amount_paise` that line's paise.
    - `description` is the entry's descriptions joined by a newline, ≤500.
    - `tax_type` maps Taxable → `taxable`, Exempt → `exempt`, Nil Rated → `nil`, Non-GST → `non_gst`; none → `taxable`.
    - `gst_rate` is IGST, else CGST + SGST.
    - A `ledger_lines` target (the item's or its party's) makes the same line a ledger line, with no item and `erp_missing: false`.
    - No target makes a ledger line with `erp_missing: true`, keeping its text, HSN, quantity and rate.
  - **Ledger lines.** Every other line becomes a ledger line with its `amount_paise` and `gst` (R22): every line that isn't the
    party's, a tax ledger's (a tax role or a split single ledger), the round-off, or an allocation line.
    - The rate is IGST, else CGST + SGST.
    - `tax_type` comes from the taxability; else `taxable` when a rate is given, else `non_gst` (call 18).
  - **Round-off:** `round_off: true`, with `round_off_ledger_id` the round-off line's ledger and `as_in_tally.round_off_paise` its signed
    paise. With no round-off line, `round_off: false`.
  - **`as_in_tally`:** `{ identity: { source_type, source_key, source_fingerprint, issued_number, reference }, taxes: { cgst_paise,
    sgst_paise, igst_paise }, round_off_paise }`.
    - The taxes come from the plan's tax lines, after the split.
    - The fingerprint is computed exactly as `gaMigCommitRow` computes it today, so re-runs match.
  - **The pure fallbacks (R13):** `BILLS_DONT_FIT`, `CASH_PARTY`, `NO_SUPPLIER_BILL_NO`, `TDS_TCS_LINE`, `ITEM_NO_LEDGER` (an
    inventory entry with an amount and no allocation) and `SPLIT_HEAD_MANY`.
- **`gaMigAccountsOf({ lines, allocation }) -> { byLedger, newRefs, agstRefs }`** and
  **`gaMigSameAccounts(a, b) -> { same, differences }`** (R12):
  - `lines` are `{ ledger_id, debit_paise, credit_paise, bill_ref }`.
  - `allocation` is `[{ ref, amount_paise }]`: the plain plan's `picks`, or the form's allocation plan named by its bills' refs.

- [ ] **Step 1: Write the failing tests.** A helper `stagedRowOf(read, id)` in the test file builds `gaVoucherRowOf`'s shape from the
  sample, and `plan` comes from `gaMigCheckVoucher` with `fakeContext()` extended.
  - `INV-1 is a sales invoice`:
    - bill-to and ship-to differ, and there's a dispatch-from;
    - two item lines carry Tally's ledger, HSN, quantity, rate, packages and order numbers;
    - the details carry the vehicle, transporter, mode road and 12 km;
    - it's due 30 days on.
  - `PUR-1 is a purchase bill: two item lines, and the freight as a ledger line at its entry's 18%; reference KB/889, bill date
    2026-04-14`
  - Review Focus 5: `PUR-2 has ledger lines only, and its freight takes the ledger master's 18%`
  - `CN-1 is a credit note with a value-only line; DN-1 a vendor debit note`
  - `item 3 with no target is a flagged ledger line keeping its text, HSN, quantity and rate; item 7 a plain ledger line`
  - `INV-3's round-off is Tally's ledger and paise`
  - `each pure fallback`:
    - PUR-3 → `BILLS_DONT_FIT`;
    - a sale to a cash ledger → `CASH_PARTY`;
    - a purchase with no REFERENCE and no New Ref name → `NO_SUPPLIER_BILL_NO`;
    - a TDS-role line → `TDS_TCS_LINE`;
    - an inventory entry with an amount and no allocation → `ITEM_NO_LEDGER`.
  - `accounts compare per ledger and per bill: a moved paisa, a renamed New Ref and a missing Agst Ref are one difference each`
- [ ] **Step 2: Run** `node --test src/ga-mig-forms.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command. Expected: PASS.

### Task 12: "As in Tally" in the bill form

**Files:**
- Modify:
  - `server/src/ga-arap-build.js`: `gaArapBuild` reads `ctx.asInTally`.
  - `server/src/ga-arap.js`: `gaArapCreateEntry`'s fifth argument, and `gaArapSpecOf`'s identity.
  - `server/src/ga-trade-rows.js`: `gaOwnEntryCount` passes over imported forms.
  - `server/src/ga-search.js`: `gaAttention`'s double-booking passes over imported forms.
- Test: `server/src/ga-trade-build.test.js` and `server/src/ga-pg-tally-forms.test.js` (new, `gaTallyBoot('tally-forms')`).

**Interfaces (Produces):**
- **`ctx.asInTally = { taxes: { cgst_paise, sgst_paise, igst_paise }, round_off_paise, tolerance_paise: 100 }`,** read by
  `gaArapBuild`:
  - R11's amounts, notes and zero-value lines. A person's form still refuses a zero value.
  - Rates:
    - a typed `gst_rate` is taken as confirmed. It carries the rule's id when it equals the rule's rate, else none;
    - no `rate_confirmed` or `rate_overridden` warning;
    - one `rates_from_tally` note.
  - R10's adjustment and its `tax_from_tally` note, or the problem `tax_differs` (`{ field: 'taxes', message }`).
  - Round-off: `round_off_paise` on the form's round-off ledger.
  - No `before_switch` warning. `item_other_customer` warnings collapse into one `items_of_another_customer` note naming the count.
  - The built result gains `notes: [{ kind, message }]`, empty unless as in Tally.
- **`gaArapCreateEntry(qc, oc, input, actor, { asInTally = null } = {})`.** With `asInTally` (the build's part plus `identity`):
  - the build gets `ctx.asInTally`;
  - there's no double-booking check;
  - it calls `gaCreateTaxedDraft(qc, oc, gaArapSpecOf(bookId, built, input.client_key ?? null, asInTally.identity), actor, { source:
    'import' })`;
  - the audit row's source is `'import'`.

  It answers `{ voucher, preview, warnings, notes }`.
- **`gaArapSpecOf(bookId, built, clientKey, identity = null)`:** `identity`'s `source_type`, `source_key`, `source_fingerprint`,
  `issued_number` and `reference` win.
- **`gaOwnEntryCount` and `gaAttention`** count only forms whose voucher's `source_type` isn't in `GA_IMPORT_SOURCES`.

- [ ] **Step 1: Write the failing tests.**
  - Pure, with `ctxOf({ asInTally })`:
    - `a line's value is Tally's amount; 3,000 × 3.10 against 9,299.00 is one note`
    - `rates are taken with no warning per line and one note`
    - `1 paisa off is put on the largest line's row and noted; 101 paise off is tax_differs`
    - `round-off is Tally's paise`
    - `no before_switch`
    - `three item_other_customer warnings become one note`
    - `a zero-value line is allowed as in Tally, and refused otherwise`
  - Pg:
    - `an as-in-Tally sales invoice is imported everywhere: source_type tally, its GUID, Tally's number, no double-booking refusal and
      no attention chip; a credit note takes the default number with Tally's as reference`
    - pin: `routes/ga-arap.js never passes a fifth argument to gaArapCreateEntry` (source text)
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** both files, plus `ga-pg-arap.test.js` and `ga-pg-trade-double.test.js` (the double-booking rule). Expected: PASS.

### Task 13: Committing documents through the form, with the check and the fallback

**Files:**
- Modify `server/src/ga-migration.js`: `gaMigCommitRow` for document rows, the order and note links, and `gaMigVoucherDryRun`'s
  counts.
- Modify `server/src/ga-pg-tally-fixtures.js`: add `gaTallyChain`.
- Test: `server/src/ga-pg-tally-forms.test.js`.

**Interfaces:** `gaMigCommitRow`, for a row whose plan has a form kind, in the row's own transaction:
1. **Build the form.** `gaMigFormOf(row, plan, ctx)`. A fallback goes to step 5.
2. **Links.**
   - A sale's item lines take `order_line_id` from R8:
     `gaMigOrderLineFor(rd, bookId, partyLedgerId, orderNo, target, taken) -> id | null`, where `taken` counts what this entry's earlier
     lines took.
   - A note takes `against_voucher_id`, and its lines `against_line_id`, from R9:
     `gaMigAgainstFor(rd, bookId, kind, partyLedgerId, agstRef) -> { voucher_id, lines } | null`. Null goes to step 5 with
     `NOTE_INVOICE_MISSING`.
3. **Check.** Build with `gaArapContext` + `gaTradeFacts` and `ctx.asInTally`.
   - A build problem goes to step 5 with `TAX_DIFFERS` for `tax_differs`, else `FORM_REFUSED`.
   - `gaMigSameAccounts` not the same goes to step 5 with `ACCOUNTS_DIFFER`.
4. **Post through the form.**
   - `SAVEPOINT ga_mig_form`, then `gaArapCreateEntry(qc, oc, { book_id, kind, form }, actor, { asInTally })`, then
     `gaSubmitVoucher(…, { source: 'import' })` as today.
   - A thrown error rolls back to the savepoint and goes to step 5 with `FORM_REFUSED` and the error's message.
   - Otherwise `came_as = 'form'`, and the build's notes join the row's problems as `FORM_NOTE` (info).
5. **Fall back.** Today's plain voucher, unchanged (the split included), with `FORM_FALLBACK` (R13) and `came_as = 'voucher'`.
   - For a sales row, the order lines step 2 would have found are closed short by their quantities (call 15). The reason is
     `Billed by <number> in Tally, which came in without its lines`, and it's audited.

Also:
- `gaMigVoucherDryRun` gains `forms: { through_form, fallback: { <code>: n } }` from step 1.
- `gaTallyChain(T) -> { masters, items, orders, vouchers }` import ids:
  1. the masters sample, committed;
  2. the items, committed with `GA_MIG_UNCHECKED=use`;
  3. Lotus and the drafts of items 3 and 4, inserted in the ERP by SQL and taken back through the results route;
  4. the orders, committed;
  5. the vouchers, committed.

- [ ] **Step 1: Write the failing tests.** `before()` runs `gaTallyChain`. Extra cases are inline `<VOUCHER>` variants in a second
  upload, as `ga-migration.test.js` writes them.
  - `INV-1 came in through the form`:
    - its two item lines name OC-101, OC-102 and PO-7001's lines;
    - pending is 0 and 2,000;
    - it keeps Tally's number;
    - its accounts equal its plan's.
  - `CN-1 names INV-1 and its first line; DN-1 names PUR-1 and item 6's line`
  - `PUR-1's GST is on Input CGST and Input SGST`
  - `PUR-2 came in through the form with ledger lines only`
  - `PUR-3 fell back with BILLS_DONT_FIT and posted as today`
  - `INV-2 (the sibling) has one items_of_another_customer note; PO-6001 isn't in the books, so there's no link and one note`
  - `INV-3's round-off is Tally's`
  - `an invoice that falls back closes its order line short by its quantity, naming it`: a variant of INV-3 with an Agst Ref.
  - `a re-run posts nothing and makes no second form`
  - `the per-ledger reconciliation ties`
  - Review Focus 2: `a later invoice billing PO-7001's pre-closed line warns order_closed and shows it over`
  - Review Focus 3: `a credit note against an invoice that fell back comes in with against_voucher_id only and warns
    note_qty_no_line`
  - Review Focus 4: `changing item 1's choice after posting answers takes_effect rebuild, with its posted lines`
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it, plus `ga-pg-migration.test.js`, `ga-pg-tally-items.test.js` and `ga-pg-tally-orders.test.js`. Expected: PASS.

### Task 14: The IRN and e-way bill as made in Tally, and the guards

**Files:**
- Modify `server/src/ga-gst-docs.js`:
  - add `gaRecordTallyDocs`;
  - the imported check in `gaIrnCancel`, `gaIrnGet`, `gaEwbExtend`, `gaEwbCancel` and `gaEwbUpdateVehicle`.
- Modify `server/src/ga-compliance-gst.js`: `gaEinvoiceExport` and `gaEwbExport` pass over imported vouchers.
- Modify `server/src/ga-migration.js`: the commit calls `gaRecordTallyDocs` for sales and credit notes, whether through the form or not.
- Test: `server/src/ga-gst-docs.test.js` (pins) and `server/src/ga-pg-tally-forms.test.js`.

**Interfaces (Produces):**
- **`gaRecordTallyDocs(qc, oc, { bookId, voucherId, guid, header }, actor) -> { irn, ewb, notes }`:**
  - The rows follow R17.
  - An IRN or e-way bill cancelled in Tally is recorded `cancelled`, with Tally's cancel date, reason and code.
  - A re-run finds each request by its `idempotency_key` and makes nothing.
- **The guard.** The five operations, and both generates as today, refuse an imported voucher before any request: 409
  `GA_GST_DOC_IMPORTED` with today's sentence, and no `ga_gst_requests` row logged.
- **The bulk exports.** `gaEinvoiceExport` and `gaEwbExport` pass over vouchers whose `source_type` is in `GA_IMPORT_SOURCES`, counted
  as `left_out_imported`.

- [ ] **Step 1: Write the failing tests.**
  - Pure pin: `cancel, fetch, extend, vehicle and both generates refuse an imported voucher before any provider call`. It's a source-text
    test, beside the file's existing pins, which stay as they are.
  - Pg:
    - `INV-1's IRN, ack and QR are recorded under a tally request in live mode, with its e-way bill by road at 12 km`
    - `the entry view shows them, and the print model has the QR`
    - `cancel, fetch, extend and vehicle are refused GA_GST_DOC_IMPORTED and log no request`
    - `a re-run records nothing twice`
    - `an IRN cancelled in Tally is recorded cancelled`
    - `the bulk e-invoice export leaves INV-1 out`
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** both files, plus `ga-pg-gst-docs.test.js` and `ga-gst-returns.test.js`. Expected: PASS.

### Task 15: The reconciliation's new parts

**Files:**
- Modify `server/src/ga-migration.js` (`gaMigReconciliation`) and `server/src/ga-mig-orders.js` (`gaMigOrderReconciliation`).
- Test: `server/src/ga-pg-tally-forms.test.js`.

**Interfaces (Produces):**
- **`gaMigReconciliation`** adds:
  - `by_document: { checked, same, rows: [{ row_id, number, came_as, file: { lines, qty_e3, paise }, books: { lines, qty_e3, paise } }] }`.
    Only the rows that differ are listed; a fallen-back row's books side has no lines.
  - `by_item: [{ item, item_lines, flagged_lines, ledger_lines }]`.
  - Task 7's GST pairs.
- **`gaMigOrderReconciliation(rd, bookId, importIds) -> { lines, ties }`:**
  - Each line is `{ order_no, line_no, item, file: { ordered, closed, billed, pending }, books: { ordered, closed, billed, pending } }`.
  - The file's billed is summed from the book's staged sales rows whose inventory names the order (party + ORDERNO + item), cancelled
    ones left out.
  - Only the lines that differ are listed.

- [ ] **Step 1: Write the failing tests.**
  - `by document, every row that came through the form ties, and PUR-3's lines show as not in the books`
  - `pending by order line ties, with the fallback closures counted as closed`
  - `by item, item 3's lines show as flagged until its choice is checked`
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it. Expected: PASS.

### Task 16: The Migration import screens

**Files:**
- Modify:
  - `client/src/components/general-accounting/intake/MigrationStart.jsx`: the Tally card offers what the file holds: masters, items,
    orders (R26) and vouchers.
  - `client/src/components/general-accounting/intake/MigrationImport.jsx`:
    - an orders import's rows: the order number, party, lines, pre-closures and status;
    - a vouchers row's mark: "Through the form", or "Accounts only: <reason>" from `came_as` and `FORM_FALLBACK`;
    - the dry run's `forms` counts;
    - the reconciliation's by-document, by-item and pending-by-order-line sections, and the GST pair rows.
  - `keys.js` and `ga-keys.test.js`, only if a new key is bound.
- Test: `server/src/ga-mig-ui.test.js`.

- [ ] **Step 1: Write the failing tests** (source pins):
  - `the Tally card offers the four imports by what the file holds`
  - `an orders import shows its lines and pre-closures`
  - `a vouchers row shows how it came in`
  - `the reconciliation draws its three new sections`
- [ ] **Step 2: Run** `node --test src/ga-mig-ui.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it and `npm run verify`. Expected: PASS.
- [ ] **Step 5: Verify** in Task 8's throwaway preview. Take both samples through every step (masters, items, orders, vouchers). Take
  screenshots of the dry run, the rows and the reconciliation, and check the console has no errors.

## Phase F — The real books (outside the repository)

### Task 17: The local loader learns the new steps

**Files:**
- Outside the repository, in `~/.local/share/ci-erp/ga-real-books-loader/`:
  - create `step0-erp-lists.mjs`, `choices.mjs`, `items.mjs`, `additions.mjs` and `orders.mjs`;
  - modify `lib.mjs` (the base URL and data folder become `GA_LOADER_PORT` and `GA_LOADER_DIR`, defaulting to the real copy's),
    `load-all.sh` and `recon.mjs`.
- In the session folder: `.claude/launch.json`. `ga-real-books-api` gains `GA_MIG_UNCHECKED=use`, and the temporary entries
  `ga-real-books-trial-api` (4943) and `ga-real-books-trial-client` (5943) are added for this task.

**Interfaces:**
- **`step0-erp-lists.mjs [--replace]`.**
  - **Reading the live ERP,** by the Global Constraints' rule:
    - the env file and port 5432, then `SET default_transaction_read_only = on`;
    - `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`;
    - a `CREATE TEMP TABLE` probe that must fail;
    - `ROLLBACK` at the end.
  - **Writing the copy:**
    - It connects to the copy's Postgres, finding the port in `GA_DEV_DIR/pgdata/postmaster.pid` as `final-check.mjs` does.
    - One transaction, with `SET LOCAL session_replication_role = replica`, inserts these tables in order, each row
      `OVERRIDING SYSTEM VALUE` with its live id:
      - `vendors`;
      - `customers` (`billing_entity_id` NULL);
      - `materials`, `dies`, `products`;
      - `tools` (`issued_machine_id` and `issued_job_card_id` NULL).
    - Every identity is then restarted past its table's highest id.
  - It refuses a copy whose tables already hold rows, unless `--replace`.
    - `--replace` empties the six tables first, which removes the additions too. Only `load-all.sh` passes it, and it makes the
      additions again.
  - It prints counts per table, never a name.
- **`choices.mjs export|import`:**
  - `export` writes the copy's `ga_import_maps` rows of kinds `item` and `party`, every column, to
    `~/.local/share/ci-erp/ga-real-books-choices.json` (mode 600).
  - `import` upserts them by `(book_id, kind, source_key)`, keeping who and when.
- **The step scripts:**
  - `items.mjs` uploads the Day Book file as `items` and commits; the server writes the unchecked choices (R1).
  - `additions.mjs` gets the additions list, runs `scripts/erp-additions-load.mjs --apply` against the copy (`DATABASE_URL` the
    copy's), and posts the results back.
  - `orders.mjs` uploads the Day Book file as `orders` and commits.
- **`load-all.sh`** runs in the spec's §8.13 order:
  1. step 0 (ERP lists);
  2. masters (step 2), then commit;
  3. `choices.mjs import`;
  4. items, then additions;
  5. year, openings, build;
  6. orders;
  7. the Day Book (step 3), then commit;
  8. password;
  9. recon.
- **`recon.mjs`:**
  - The check against `Allledgers.xml` takes each GST pair as one ledger.
  - It adds a counts-only summary:
    - documents through the form, and accounts-only by reason;
    - item lines against flagged lines;
    - pending by order line;
    - IRNs and e-way bills recorded.

- [ ] **Step 1: Run a trial build into a trial copy.** `GA_DEV_DIR=~/.local/share/ci-erp/ga-real-books-trial`, ports 4943/5943. Run
  `load-all.sh` with `GA_LOADER_DIR` and `GA_LOADER_PORT` pointing at it. Step 0 reads the live ERP read-only.
- [ ] **Step 2: Check the trial.** Expected:
  - the ledger check equals 27 Nov's, with the pairs taken as one;
  - every document row came through the form, or accounts-only with a reason;
  - pending by order line ties;
  - the IRN count equals the file's e-invoiced documents;
  - every GA screen opens without an error.

  If not, fix the cause (systematic debugging) and re-run.
- [ ] **Step 3: Remove the trial.** Delete the trial folder (it holds real data and is this task's own scratch) and the two temporary
  launch entries.

### Task 18: Rebuild the real-books copy (on Anik's word only)

- [ ] **Step 1: Ask Anik:** "Rebuilding the real-books copy replaces anything you've entered in it by hand. Your item and party choices
  are kept. Rebuild it now?" Wait for a clear yes in chat.
- [ ] **Step 2: Keep what's there.**
  - Run `choices.mjs export`.
  - Stop the two `ga-real-books-*` servers.
  - Move `~/.local/share/ci-erp/ga-real-books` aside as `ga-real-books.before-<date>`. Delete nothing; that waits for his word.
- [ ] **Step 3: Rebuild.** Start `ga-real-books-api` (with `GA_MIG_UNCHECKED=use`) and `ga-real-books-client`, then run `load-all.sh`.
- [ ] **Step 4: Check it** as Task 17 Step 2 does, and take screenshots of Migration › Items, one imported invoice with its print, and an
  order.
- [ ] **Step 5: Write the report and the notes.**
  - Write `reports/ga-real-books-items-orders-<date>.md` in the session folder, with counts only, and the points for Anik and his CA. It
    says that the checking on Migration › Items is now his team's.
  - Update the memory note `ga-real-books-tally-load`.

## Not in this build (spec §10)

These are not in this build:
- the checked additions list loaded into the live ERP;
- GA's migrations applied anywhere but locally;
- the live switch;
- Tally's "Sales Order Outstandings" export for orders placed before the books.

The vouchers upload is one POST, within the existing 25 MB local limit. Before a live switch on Vercel, whose body limit is 4.5 MB, it
must be sent in parts. That's a §10 item, recorded here so it isn't lost.
