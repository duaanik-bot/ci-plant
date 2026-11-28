# General Accounting: its own sales orders, and invoices and bills with item lines (design, 21 Nov 2026)

**Status:** approved by Anik on 23 Nov 2026 ("Approve it"). Nothing is built yet. The project never commits from a session, so this
file is not committed either, and no remote database is touched. The work happens in worktree `feat/general-accounting`, with the local
preview only. The build plan is `docs/superpowers/plans/2026-11-23-ga-own-invoicing.md`.

**Changed while planning (23 Nov), for Anik to confirm:** imported Tally credit notes take GA's default numbering, and keep Tally's
number as their reference. The returns and the IRP already use that reference as the document's number. Only imported sales invoices
keep Tally's number as their voucher number. A voucher number is used once across both books, and Tally numbers credit notes 1, 2, 3…
in every company and year. Keeping those numbers would stop the second book's credit note 1 from importing. This narrows §8.11, §8.17
and call 20.

**In one line:** General Accounting (GA) gets its own sales orders and item-wise documents: sales invoices, credit and debit notes,
and purchase bills. Every item and party on them comes from the ERP's masters. They never touch the ERP's own orders, dispatches,
invoices or purchases. GA's existing bill form stays the one path by which any of these entries posts.

**Not in this file:** no figures, party names or item names from the company's real books. Anik's Tally export was read on his Mac
only. The counts it gave live in a local note outside this repository. Everything below describes what is needed, not his numbers.

---

## 1. Why

Anik keeps the company's books in TallyPrime today, and GA is being built to take that over. His Tally export shows how invoicing
is actually done:

- **Sales invoices are item-wise.** Each line has an item, a quantity, a rate, line text and a number of packages. GST is worked out
  per line by HSN. Nearly every invoice carries an IRN and an e-way bill. The header carries the transport details (transporter,
  vehicle, destination) and the buyer's order number. Most invoices are interstate.
- **Almost every sales line is billed against a sales order.** The sales order's number is the customer's PO number, typed by hand.
- **Freight on a sale** is billed as its own line, at the same GST rate as the goods on that invoice.
- **Credit notes** are mostly value-only (rate differences) against an invoice, and they are e-invoiced too.
- **Purchase bills** mix item lines (board, inks, plates, dies, bought-in cartons) with expense lines (repairs, freight, courier,
  office) on one bill. They keep the supplier's bill number. Many item lines carry no quantity.
- **Not used in Tally:** purchase orders, goods receipts, delivery notes, batches, godowns, discounts, cost centres and
  manufacturing entries.

GA's bill form already posts sales invoices, notes and purchase bills, with a quantity and rate typed on each line. But each line
is a ledger, not an item, and there are no orders. Some details are typed at the moment of a request or not held at all:

- the buyer's address and PIN, the consignee, the transport details, and the quantity of each item, which the e-invoice, the e-way
  bill and the printed tax invoice all need;
- quantities per HSN, which the GSTR-1 HSN summary needs. Today it tells the person to fill them in by hand.

To replace Tally for invoicing, GA needs item lines, its own orders and an invoice's full details, all held where reports can read
them.

## 2. What Anik decided

- **His brief for this part:** GA gets its own invoicing and procurement with product entries. It uses the ERP's masters
  completely, with no masters re-created. It has no connection to the existing modules' transactions. Linking or cloning comes
  later.
- **On orders,** in his words: "we have in erp thats an independent setup and this one seperate standalone independent so
  technicallyu they stay both". GA keeps its **own** sales orders, separate from the ERP's. Until the two are linked, the same
  customer PO is entered in both. This is read as the standing principle: GA stands alone for transactions, and uses the ERP only
  for masters.
- **The approach:** option 2 of §7 ("Go with 2").
- **The switch from Tally,** his answer on 22 Nov: mid-year, at the start of a month, with GA carrying on Tally's numbers. The month
  itself is set before live (§10).
- **Standing rule for this project:** warn, don't refuse. Unusual input gets a clear warning and goes ahead. It is never a hard stop
  unless the books would be wrong.

## 3. Goals

1. **Sales orders in GA.** Each has a header and item lines. Pending quantity is tracked per line, lines can be closed short, and
   orders can be amended and cancelled.
2. **Sales invoices with item lines.**
   - Items are picked from the ERP's products (the customer's own first), materials and tools.
   - Lines can be billed against GA's sales orders.
   - Ledger lines (freight, rent, services) can sit on the same invoice.
3. **The invoice holds everything Tally's does.**
   - Bill-to and ship-to details, and the dispatch-from address when it differs.
   - The transport details and the buyer's order references.
   - Packages and line text per line.
   - Round-off, and GST by place of supply.
4. **Credit and debit notes against an invoice's lines,** either value-only or with a quantity.
5. **Purchase bills with item lines and expense lines together.** They keep the supplier's bill number and date, and allow lines
   with no quantity. Debit notes to vendors work the same way against a bill's lines.
6. **The IRN and e-way bill are fed from the document.** The address, PIN, quantities, UQC and transport no longer need retyping.
   They stay in test mode until the GSP is connected.
7. **A printed A4 tax invoice in Tally's standard GST layout.** It carries the IRN and QR, the e-way bill, the consignee and buyer,
   the items, an HSN-wise tax summary, the amounts in words, the bank details, the declaration and the signature block.
8. **Reports:**
   - pending sales orders;
   - item-wise sales and purchase registers;
   - lines still waiting for an ERP item;
   - a GSTR-1 HSN summary with real quantities.
9. **Per book.** Each book (CI and the second book) has its own orders, rules and series.

## 4. Non-goals (this build)

- **No stock.** Item lines never move stock quantities or value. Closing stock stays a value on the Stock-in-Hand ledger, as now.
- **No purchase orders, goods receipts or delivery notes.** Tally doesn't use them. They can be added later in the same standalone
  way as sales orders.
- **No link to ERP transactions.** GA never reads or writes the ERP's orders, dispatches, invoices, purchase requests or goods
  receipts. Linking them is a later project.
- **No new masters for parties or items.** No GA customer, vendor or item master. GA reads the ERP's. Only GA's own accounting
  masters gain what they need: party addresses, item tax defaults and posting rules.
- **No live IRN or e-way bill.** These stay in test mode until the GSP is connected.
- **Left out:** a sales-order print, mailing an order confirmation, discounts, batches, godowns, cost centres and price lists.
- **Not imported from Tally in this build:** its stock items and its pending orders (see §10).

## 5. Anti-goals: these would make it a failure even if it works

- An invoice whose accounting entry says something different from its lines.
- An invoice's lines, amounts, tax or parties' tax identities changing after it posts. Only the audited updates of §8.12 are allowed.
- A pending order quantity that is wrong, for example because two people billed the same line at the same moment.
- GA writing anything into an ERP master or ERP transaction table.
- The same sale or purchase booked twice in one book: once from GA's own entry and once from the ERP integration.
- An invoice number GA issues that Tally already issued, an IRN GA keeps that belongs to another invoice, or a second IRN for a
  document Tally already e-invoiced.
- A hard stop where Tally would let the accountant go on: over-billing an order, a rate unlike the order's, an item belonging to
  another customer, a missing quantity. Each of these gets a warning instead.
- Real company data (Tally figures, party or item names) in code, tests, fixtures or this repository. The repository is public.

## 6. Constraints

- **GA's existing rules hold:**
  - A posted voucher is never edited. A correction is a reversal and a fresh entry; GA already has a replace flow
    (`replaces_voucher_id`).
  - A form is frozen with its voucher once that posts (`ga_arap_form_guard`, `GA_POSTED_IMMUTABLE`).
  - A voucher number is minted at posting, never earlier.
  - Every row carries a `book_id`, and composite foreign keys keep a row in its own book.
  - Money is whole paise, rates have at most four decimals and quantities at most three.
- **GA migrations follow the house pattern:**
  - idempotent, with row-level security on and the anon and authenticated API roles revoked;
  - the guarded realtime ping, and new tables listed for `GA_EXT_TABLES`;
  - replayed locally by `server/src/db.js init()`;
  - never applied to a remote database without Anik's word in that session. A deploy never runs GA migrations.
- **The ERP's masters, as they are today (read, never written):**

  | Master | What it holds | What it lacks |
  |---|---|---|
  | `customers` | city, state, GSTIN | an address line, a PIN |
  | `vendors` | address, state, GSTIN | a PIN |
  | `products` | customer (required, so a product belongs to one customer), product type, GST %, party item code | an HSN, a unit |
  | `materials` | category, unit, HSN, GST rate | |
  | `tools` | family (die, plate, block, shade card), code, title | |

- **GA's party ledgers:**
  - They link to an ERP customer or vendor by `party_type` and `party_id`, with no foreign key.
  - Only one ledger per book can link to a given ERP party (`ga_ledgers_party_key`).
  - They hold GSTIN, PAN, state, credit days and the TDS rule, but no address or PIN.
- **The seller's details** come from the book's ERP billing entity and GA's tax profile, as they do today.
- **GA's bank accounts** keep only the last four digits of an account number (`ga_bank_accounts.account_last4`, "never the whole
  number"). This build doesn't change that.
- **GST rates** come from GA's dated GST rate rules, which match on the longest HSN prefix. With no rule, or a changed rate, the
  person confirms the rate. Unchanged.
- **Numbering:**
  - There is one series per book, year and voucher type (`ga_number_series`), with a prefix, width and yearly restart. The next
    number is the larger of the series' start number and one past the highest number already used.
  - Vouchers imported from Tally post through GA's own posting, so they take GA numbers from the same series. Tally's own number
    is kept only as the reference.
  - A series needs a prefix or a suffix (`gaSeriesCheck`): GA refuses numbers that are only digits. Every number is used once
    across the books (`ga_vouchers.number` is unique).
- **The IRP's duplicate answer (2150).** Today GA keeps the IRN named in that answer as the voucher's own IRN
  (`gaKeepDuplicateIrn`).
- **The ERP integration** (`ga-integrations.js`) can post the ERP's sales invoices, purchase bills and goods receipts into a GA book.
  Each source is off until someone turns it on.

## 7. Approaches considered

1. **Grow today's bill form.** Item lines, transport details and orders would all go inside the bill form's saved block (JSON).
   - For: quickest to build, and posting doesn't change.
   - Against: orders don't fit, because every saved form must belong to a voucher and an order never posts. Pending quantities,
     item-wise registers and the HSN summary would all have to dig through the blocks.
2. **A documents layer on top of the bill form (picked).** Orders get tables of their own. Invoice lines and invoice details are
   written as rows, so each line knows its ERP item and the order line it bills. The invoice still posts through today's bill form,
   so GST, bill-by-bill settlement, GSTR-1, the IRN and the e-way bill stay on one tested path.
   - For: pending orders, registers and the HSN summary become plain lookups.
   - Against: there are new tables, and a rule that the posted entry and the rows always come from the same form.
3. **Items inside the accounting entries,** as Tally stores them. Orders would be entries that never post.
   - For: closest to Tally's own model.
   - Against: it changes the core tables that every report, lock and audit reads, and every report would have to filter out the
     orders. That makes it the riskiest.

**Anik picked 2.** Orders need real lines to track what's pending, and option 2 leaves the built and tested posting path alone.

---

## 8. The design

### 8.1 Where things live

```
ERP masters (read only)          General Accounting
customers ─┐                     ga_ledgers ─── ga_party_addresses                (new)
vendors ───┘ party link
products ──┐                     ga_sales_orders ─── ga_sales_order_lines         (new)
materials ─┤ item on a line                              ▲ billed by
tools ─────┘                     ga_arap_forms.form  (what was typed: THE record)
                                   │  gaArapBuild ──► ga_vouchers / ga_voucher_lines / ga_voucher_taxes   (as today)
                                   ├─ every save, from the same cleaned form, same transaction:
                                   │    ga_arap_lines    one row per line                      (new)
                                   │    ga_arap_details  one row per form: the header details  (new)
                                   └─ after posting: ga_arap_detail_updates (audited dispatch and address updates, §8.12)  (new)
                                 ga_item_defaults · ga_item_overrides · ga_item_ledger_rules   (new: book settings)
                                 ga_einvoices / ga_ewaybills (as today) ◄── fed from the rows above
```

Table names are proposals; the builder may rename them.

**Why the rows are written from the form, and not the other way round.** The form is already three things today:

- what `gaArapBuild` posts from;
- what an entry reopens from;
- what the invoice prints from.

Moving the record into rows would change all three. Instead, one writer works from one input inside one transaction, so the form
and the rows can never disagree, and a test checks that they match. Rows are rewritten on every save of a draft. They freeze with the
form when the voucher posts, under the same guard.

### 8.2 Item lines and ledger lines

Every line on an invoice, note or bill is one of two kinds:

- **An item line** names one ERP item: a product, a material, or a tool (die, plate or block). It posts to the ledger the item ledger
  rules pick (§8.4), and the person can change that ledger on the line.
- **A ledger line** names a GA ledger directly: freight, rent, repairs, a service or an expense. This is exactly today's line.
  - A ledger line may be flagged **"an item the ERP doesn't have yet"**. A report lists these lines as a to-do list for the ERP's
    masters. A posted entry keeps its ledger line; it is never re-linked to the item afterwards.

**Every line carries:**
- line text, HSN/SAC, quantity (optional on any line), unit as printed, UQC, rate and amount;
- GST type and rate, with the confirmation as today;
- packages (short text, e.g. "20 boxes", optional);
- ITC eligibility on purchases, and dimensions, as today.

**An item line also records, as they were at entry** (so a later rename in the ERP never changes a posted invoice):
- the item's source, id, code and name;
- the party item code, for products that have one.

**An invoice line** may also name the sales order line it bills. **A note line** names the invoice or bill line it is against.

**The item picker:**
- **Sales:** opens on the party's own products (those of the ERP customer the party ledger is linked to), active ones first. One key
  widens it to all products, materials and tools.
- **Purchases:** opens on materials, then tools, then products (cartons and labels bought in).
- **When the picker can't offer something,** it warns and lets the person go on:

  | Case | What the form does |
  |---|---|
  | Another customer's product | Warns, and lets it go on the line. |
  | An inactive item | Warns, and lets it go on the line. |
  | A party ledger with no ERP customer link | Says the party has no products, and offers the link (in the ledger master) or a ledger line. |
  | An item the ERP lacks | It is added in the ERP's own master screens. Until then it goes on a flagged ledger line. GA never creates or changes an ERP master. |

### 8.3 HSN, unit and UQC on an item line

The line fills its HSN/SAC, its unit as printed and its UQC from the first of these that has a value:

1. **This item's override** in GA, per book (`ga_item_overrides`).
2. **The ERP item's own value,** where the ERP holds one: a material's HSN and unit. Products hold neither.
3. **The default for the item's kind,** per book (`ga_item_defaults`). A kind is a product type (carton, label, shipper label,
   leaflet, none), a material category, or a tool family.
4. **For the UQC only:** the UQC the book's HSN code carries (`ga_hsn_codes.uqc`).
5. **Nothing found:** the person types it, and the line warns. A goods line without a UQC also warns that an e-invoice needs one.

The person may still change HSN, unit or UQC on a line; a change from the default warns. **The GST rate is never stored on an item.**
It stays with GA's dated GST rate rules by HSN prefix, exactly as now. This is Tally's habit of putting HSN and rate on the stock
group, but with dated rules. GA doesn't read the ERP's `products.gst_pct` or `materials.gst_rate` for posting.

The kind defaults and the overrides are book settings, entered once on a small keyboard-driven Masters screen. **No tariff code or
rate is assumed in code.** The local preview seeds made-up demo values.

### 8.4 Which ledger an item line posts to, and charges that take the goods' rate

`ga_item_ledger_rules` holds one rule per row, per book:

- **purpose:** `sales`, `sales_return`, `purchase` or `purchase_return`;
- **supply:** within the state, interstate, or either;
- **GST rate:** a particular rate, or any;
- **the ledger** the line posts to.

**Which rule a line uses:**
- The purpose follows the entry: sales invoices and debit notes to customers use `sales`; credit notes use `sales_return`; purchase
  bills use `purchase`; debit notes to vendors use `purchase_return`.
- Among the rules for that purpose, the most particular wins: supply first, then rate.
- With no rule, the line asks for a ledger, as today's lines do.
- The ledger used is written on the line, so the record says where each line posted.

This takes the place of Tally's voucher classes, such as its separate interstate and local sales classes.

**Charges that take the goods' rate.** A ledger, such as freight outward, packing or loading, can be marked **"GST follows the
goods"**.
- **All goods at one rate:** a line on that ledger takes that rate, with no confirmation. This is how Anik's Tally invoices bill
  freight today.
- **Goods at mixed rates:** the line takes the rate of the goods line with the largest value, and warns that the CA should confirm
  this for invoices of mixed rates.
- **Not marked:** the line takes its own HSN/SAC rule's rate, as any ledger line does.

### 8.5 Party addresses

`ga_party_addresses` holds one or more addresses per party ledger. Each has:

- a label, and the name as printed;
- two address lines, the place (city or town), the PIN and the state code;
- a GSTIN, defaulting to the ledger's;
- an optional phone and e-mail;
- "default for billing" and "default for shipping" marks, and an active flag.

An address may carry a GSTIN in another state. That covers a customer or supplier registered in more than one state, which needs one
ledger because only one ledger per book can link to an ERP party.

**On an invoice:**
- **Bill to** fills from the default billing address. **Ship to** fills from the default shipping address, or else the bill-to.
- Both are copied onto the invoice: name, address, place, PIN, state and GSTIN. They can be changed there, for that invoice only.
- **Place of supply** defaults to the bill-to's state (the bill-to/ship-to rule) and can be changed.
- **The GSTIN the invoice carries is the bill-to's.** It is the one printed, sent for the IRN, and carried on the tax rows into
  GSTR-1. This is a small change to `gaArapBuild`, which reads the ledger's GSTIN today.

**On a purchase bill,** the supplier's address is picked the same way (§8.10).

**Where the addresses come from:**
- Where the ERP holds address facts (a vendor's address, state and GSTIN; a customer's city, state and GSTIN), they prefill a party's
  first address once. This is a starting point, not a link.
- The Tally ledger import also proposes addresses (§8.17).

### 8.6 Sales orders

**`ga_sales_orders`** holds one row per order:
- book, party ledger;
- the order number, which is the customer's PO number, typed;
- order date, our reference, default due date, payment terms and narration;
- status (`open`, `closed` or `cancelled`), with the reason and who and when for closing or cancelling;
- the usual who and when columns.

**`ga_sales_order_lines`** holds one row per line:
- order and line number;
- the item (source, id, code and name, as recorded at entry), line text, quantity, unit, UQC, rate and amount;
- HSN, filled as in §8.3, and the GST rate shown for information only, from the rule;
- an optional due date, defaulting from the header;
- the quantity closed short, with its reason and who and when.

**What an order is and isn't:**
- **An order never posts.** It is in no balance, accounting report or GST return.
- **Its number is typed, not drawn from a series.** The same number twice for the same party is a warning to confirm. Different
  parties may share a number.
- **Lines are items only,** with no ledger lines.

**What's pending on a line:** pending = ordered − billed − closed short.
- **Billed** is the quantity on lines of posted, unreversed sales invoices that name the line.
- Quantities on draft or submitted invoices show separately, as **on drafts**, so two people can see they are billing the same line.
- Pending is computed, never stored as a counter, so it can't drift. It never shows below zero; billing beyond it shows as "billed
  over by …".
- **A credit note doesn't change pending.** If goods are to be sent again, the order line's quantity is raised (orders can be
  amended).

**Warnings, never refusals:** billing more than pending, billing at a rate other than the order's, and cutting a line below what's
already billed.

**Changing, closing and cancelling:**
- An open order can be amended: header, lines, quantities and rates. Each change goes into GA's audit trail.
- A billed line can't be removed, because invoice lines point at it. Removing it closes the rest short instead.
- **Close short** works on a line or a whole order, with a reason. Undoing it is allowed and audited.
- **Cancel** applies to an order with nothing billed, with a reason. For an order with billing, the form offers to close it short
  instead.
- **Shown status:** Open (something pending), Billed (nothing pending; computed), Closed (closed short) or Cancelled.

### 8.7 What the bill form gains, and the two new row tables

The form (`ga_arap_forms.form`) stays the record of what was typed, and is frozen at posting. It gains:

- **Per line:** the item (§8.2), UQC, packages, the flag for an item the ERP doesn't have yet, and either the order line (on a sales
  invoice) or the line it is against (on a note).
- **In the header,** for the item kinds only:
  - bill-to and ship-to (§8.5), or on a purchase bill the supplier's address;
  - dispatch-from, optional and defaulting to the book's own address;
  - the buyer's order number and date, typed, for an invoice billed without a GA order. With GA orders, the print takes these from
    the orders;
  - other references and payment terms;
  - dispatch: dispatch document number, dispatched through (the transporter's name), the transporter's ID, mode, vehicle number
    and type, LR/RR number and date, distance in km, destination, and terms of delivery.

**At every save** (draft, submit or post), the same cleaned form, in the same transaction, rewrites two tables:

- **`ga_arap_lines`**, one row per line:
  - book, form, voucher, line number, and the voucher line and tax row it posted as;
  - kind, ledger, the item fields, line text, HSN/SAC, quantity, unit, UQC, rate, taxable amount, GST rate and packages;
  - the order line or the line it is against, and ITC.
- **`ga_arap_details`**, one row per form, with the header details above as columns.

**Nothing else writes these two tables,** and both freeze with the voucher. Reports, pending orders, the HSN summary, the e-invoice
and the e-way bill read them, with the latest update of §8.12 on top of the details. The existing forms without items keep working.
GA isn't live, so nothing needs backfilling, though a script may backfill the preview's demo data.

### 8.8 A sales invoice, start to finish

```
Sales invoice · CI · number given on posting                          Date 21-11-2026
Party     [Demo Pharma Ltd                ]  Bill to [Head office · 03 · GSTIN …]  Ship to [Same]
Place of supply  03                          Orders  PO-4471 (12-11), PO-4502 (15-11)    [F4 From orders]
──────────────────────────────────────────────────────────────────────────────────────────────────
 #  Item                         Order line     Qty  Unit      Rate      Amount   HSN       GST
 1  Carton DP-110 · 10x5x3 cm    PO-4471 · 2  10,000  NOS    2.4500   24,500.00   48192090  5%
      Line text: Batch AB12   Packages: 20 boxes
 2  Freight outward (ledger)                                           1,500.00   996791    5% (follows the goods)
──────────────────────────────────────────────────────────────────────────────────────────────────
                         Taxable 26,000.00 · IGST … · Round-off … · Total …
Dispatch  Transporter [..]  Vehicle [..]  LR no/date [..]  Destination [..]  Terms of delivery [..]
Settlement  New bill reference, due 21-12-2026            [Save draft] [Post]   then: Print · IRN · E-way bill
```

All names and figures in the sketch are made up.

1. **Party.** Type to narrow; only party ledgers are offered. Bill-to and ship-to fill from the party's addresses, and the place of
   supply from the bill-to.
2. **From orders.** A key lists the party's pending order lines, earliest due first, with the order number and date, item,
   pending quantity, rate and due date. The person ticks lines and adjusts quantities. Each becomes an item line carrying the
   order's item, line text and rate, with HSN and UQC from §8.3 and the ledger from §8.4.
3. **More lines.** Item lines through the picker, and ledger lines such as freight.
4. **Details.** One panel for transport and references. The transporter and destination prefill from the party's last posted
   invoice.
5. **Totals.** GST per line as today (CGST and SGST, or IGST, by place of supply), round-off, and TCS when applied.
6. **Settlement** as today: a new bill reference, with the due date from credit days.
7. **Save, submit and post** as GA's vouchers do today. The number is given at posting.
8. **After posting:** Print, IRN and e-way bill, and Update dispatch details (§8.12).

### 8.9 Credit and debit notes against an invoice's lines

- **Pick the invoice** from the party's posted invoices. The note offers the invoice's lines. Each becomes either:
  - **a value,** for a rate difference: no quantity, just an amount; or
  - **a quantity returned,** at the invoice's rate, which can be changed.
- **Links:** each note line names the line it is against. The note itself names the invoice (`against_voucher_id`, as today).
- **A note always names the invoice or bill it is against,** as GA requires today.
  - A Tally-era invoice imported into GA can be named. It has no line rows, so the note's lines are value lines.
  - The builder makes sure imported invoices qualify: posted, of the right type, with the party set.
- **Warnings:** a quantity beyond what was billed less earlier notes, or a value beyond the line's, warns.
- **Ledgers:** credit notes post to sales-return ledgers by the rules, debit notes to customers to sales ledgers, and debit notes to
  vendors to purchase-return ledgers.
- **E-invoicing:** credit and debit notes to registered customers go through the existing IRN path.

### 8.10 Purchase bills and vendor debit notes

- **Header, as today:** the vendor; the vendor's bill number and date, which are the entry's reference; the supplier state; the place
  of supply; reverse charge; TDS.
- **The supplier's address** is picked from the vendor ledger's addresses (§8.5), as a sale picks the bill-to. Its GSTIN and state
  are the ones the bill's tax rows carry. A bill from the vendor's registration in another state then matches GSTR-2B and the ITC
  register.
- **Lines:** item lines and expense lines on one bill.
  - The picker opens on materials, then tools, then products.
  - Any line may have no quantity: freight, services, labour charges.
- **Posting:** item lines post to purchase ledgers by the rules; expense lines post to their own ledgers. ITC per line, as today.
- **A debit note to a vendor** works against a bill's lines, the same way as §8.9.
- **Not on this side:** no orders and no goods receipts. Purchase bills aren't printed for the vendor; the existing voucher print
  stays.

### 8.11 Numbering, and the switch from Tally

- **Sales invoices, credit notes and debit notes** number from GA's existing series: one per book, year and voucher type, with a
  prefix such as `CI/26-27/`, four digits and a yearly restart. The number is given at posting.
- **Rent invoices** are sales invoices in the same series. GA allows one series per voucher type per year, so a separate rent series
  like Tally's would mean changing GA's numbering. That is left for later.
- **Purchase bills** keep the vendor's number as their reference, and get GA's own purchase number at posting, as today.
- **Sales orders** carry the number typed (§8.6).

**The switch from Tally.** Anik's answer (22 Nov): mid-year, at the start of a month, with GA carrying on Tally's numbers.

- **One date per book, always the first of a month.** From that date GA issues the book's sales invoices, credit notes and debit
  notes, and Tally issues none. The switch month's GSTR-1 comes wholly from GA, and every earlier month's from Tally.
- **Sales invoices carry on Tally's numbers.** GA's sales series for the year is set in Tally's text: the same prefix, four digits
  and a yearly restart. Its first number is one past Tally's last invoice, cancelled ones included.
  - GA's next number is never below a series' first number, and always one past the highest number of the series' text in the
    books. So GA never gives an invoice a number that an imported Tally invoice carries.
  - A GA credit note against a Tally-era invoice names that invoice by its real number.
- **Credit and debit notes start GA's own series at the switch.** Tally numbers its credit notes 1, 2, 3… and its debit notes the
  same way, so the two counts share numbers. GA refuses a series of digits only, because such a number couldn't be told from another
  year's. The GST rules allow a second series in a year, and the return's list of documents issued shows both.
- **An admin sets the switch in Setup › Numbering:** the date and the three series, together.
- **A GA invoice or note dated before the switch gets a warning:** that month's documents were issued from Tally, and its GSTR-1 may
  already be filed.

**What the Tally import changes (§8.17):**

- **An imported Tally voucher never takes a number from a series set in Setup › Numbering.** Today it would, so an entry imported
  after the switch would take numbers from the middle of GA's live series.
  - Sales invoices, rent included, and credit notes keep Tally's own number. The IRP and the filed returns know them by it.
  - Debit notes and every other voucher take GA's default numbering, with Tally's number as their reference, as today. Tally's
    debit notes share their numbers with its credit notes, and most of them are to suppliers.
- **A Tally invoice or note dated on or after the switch is imported with a warning.** It was really issued, so the books need it,
  but Tally issued it after GA took over.

**Three guards. Each is a hard stop, because the books or the GST portal would otherwise be wrong:**

- **A Tally sales invoice or credit note whose number GA's books already hold isn't imported.** The import lists it next to the GA
  entry that holds the number. Two documents can't share a number, so one of them must be cancelled where it was made.
- **GA keeps a duplicate's IRN only when it is this invoice's.** The IRP's duplicate answer (2150) names the IRN it already gave
  that document number.
  - GA keeps that IRN only when it can tell the IRN belongs to this invoice: either GA itself sent an earlier request for this
    voucher whose answer was lost, or the IRP's record matches the invoice's date, buyer GSTIN and value.
  - Otherwise GA keeps nothing, and says the number was already used on the IRP.
- **GA requests no IRN or e-way bill for a voucher imported from Tally.** Tally made them, or chose not to. A second request would
  put a second document on the GST portal.

### 8.12 What can change after posting, and corrections

- **Before posting,** a draft can be changed freely.
- **After posting, without touching the books:** an audited **dispatch update** (`ga_arap_detail_updates`, append-only, with who,
  when, what changed and why) can change only these:

  | What | When |
  |---|---|
  | The transport details: transporter and their ID, vehicle number and type, LR/RR number and date, destination, distance | At any time. |
  | The bill-to and ship-to address lines, place and PIN | Only while the invoice has no active IRN or e-way bill. |

  - **Never changed this way:** a GSTIN, a state, the place of supply, a line, an amount or the tax.
  - The form itself stays frozen. The print and the IRN and e-way bill requests read the form with its latest update on top.
  - A vehicle change made on an e-way bill (which GA already supports) writes an update too, so the print and the e-way bill agree.
- **Any other correction** is a reversal and a fresh entry. The invoice's **Cancel and re-enter** action uses GA's replace flow:
  - it reverses the invoice;
  - it opens a new draft carrying the same document (lines, order links and details), marked as replacing it;
  - the reversed invoice's order quantities are freed at once.
- **When the invoice has an active IRN:**
  - Within the IRP's 24 hours, the action cancels the IRN first, through the existing cancel.
  - After 24 hours the IRN can't be cancelled. The action says so plainly: the right correction is now a credit or debit note.
    Going ahead anyway leaves GA and the GST portal disagreeing, and the warning says that too.
  - The same applies to an active e-way bill.

### 8.13 E-invoice and e-way bill, fed from the document

The existing buttons and server operations stay (`ga-gst-docs.js`), in test mode until the GSP is connected. For a form with rows,
the request's data comes from the document, with its latest dispatch update on top:

- **Parties:** the buyer is the bill-to. Ship-to and dispatch-from go in only when they differ.
- **Items:** each item's quantity, UQC and unit price come from its line row.
- **Transport:** the e-way bill's transport comes from the details row. It prefills the e-way bill dialog and can still be changed
  there.

The request still asks for what the document doesn't hold: an older entry, or a PIN left blank. The IRN guards of §8.11 apply to
every request: a duplicate's IRN is kept only when it is this invoice's, and a voucher imported from Tally gets no request.

### 8.14 The printed tax invoice

The print is rebuilt from `arap/Prints.jsx`. It prints from the frozen form with its latest dispatch update, on A4 portrait, in
Tally's standard GST layout:

```
                               TAX INVOICE                        (ORIGINAL FOR RECIPIENT)
IRN …                                 Ack No …   Ack Date …                              [QR]
┌──────────────────────────────────┬────────────────────────┬────────────────────────┐
│ Seller: the book's letterhead    │ Invoice No.            │ Dated                  │
│ address · GSTIN · State          │ e-Way Bill No.         │ Mode/Terms of Payment  │
├──────────────────────────────────┤ Buyer's Order No.      │ Dated                  │
│ Consignee (Ship to)              │ Dispatch Doc No.       │ Other References       │
│ name · address · GSTIN · State   │ Dispatched through     │ Destination            │
├──────────────────────────────────┤ LR/RR No. & date       │ Motor Vehicle No.      │
│ Buyer (Bill to)                  │ Terms of Delivery                               │
│ name · address · GSTIN · State   │                                                 │
└──────────────────────────────────┴─────────────────────────────────────────────────┘
 Sl │ Description of Goods                 │ HSN/SAC │ Quantity │  Rate  │ per │  Amount
  1 │ item name · party item code          │ …       │ …        │ …      │ NOS │  …
    │   line text · packages               │         │          │        │     │
  2 │ Freight outward                      │ …       │          │        │     │  …
    │                         IGST (or CGST and SGST) · Round off             │  …
    │ Total                                │         │ total    │        │     │  ₹ …
 Amount chargeable (in words): …
 HSN/SAC │ Taxable value │ Integrated tax: rate, amount (or Central and State) │ Total tax
 Tax amount (in words): …
 Company's PAN · Declaration · Bank details               for <book name> · Authorised Signatory
 This is a computer-generated invoice.
```

- **Copies:** Original for Recipient, Duplicate for Transporter and Triplicate for Supplier. Print one copy or all three.
- **Buyer's order numbers:** with several orders, each order's number and date is listed.
- **Bank details** come from a new free-text setting in the book's invoice settings, "Bank details as printed on invoices" (account
  name, bank, account number, IFSC, branch).
  - The setting is separate from GA's bank accounts, which keep only the last four digits, as now.
  - The text is what every customer sees on the invoice anyway.
- **A draft** prints with "DRAFT: not a tax invoice" and no number.
- **Credit and debit notes** print in the same layout, with their own title and the original invoice's number and date.

### 8.15 Reports

All of these print and export as GA's reports do (`reportKit`).

- **Pending sales orders.** Columns: party, order number and date, item, ordered, billed, on drafts, closed short, pending, rate,
  pending value, due date and days overdue.
  - It filters by party, by item and to overdue lines.
  - Enter opens the order. From a pending line, "Bill" starts an invoice with that line.
- **Sales register, item-wise.** Columns: date, number, party, item, quantity, unit, rate, taxable value, GST and total. It can be
  totalled by item, by party and by month.
- **Purchase register, item-wise.** The same on the purchase side, with the expense lines included.
- **Lines waiting for an ERP item.** The flagged ledger lines: a to-do list for the ERP's masters.
- **GSTR-1 HSN summary.** Quantities come from the line rows, summed by HSN, UQC and rate, with the B2B and B2C split GSTN's current
  format asks for. The "fill the quantities by hand" problem stays only for entries without rows.

### 8.16 Screens and keys

- **Gateway:**
  - Transactions gains Sales order.
  - Reports gains pending sales orders, the two item-wise registers and the waiting lines, under Display More Reports.
- **Masters gains:**
  - **Item HSN and units:** the kind defaults and the overrides.
  - **Item posting ledgers:** the rules, and the "GST follows the goods" mark on a ledger.
  - **Party addresses,** inside the ledger form.
- **Invoice settings gain** the bank details as printed.
- **Keys.** The new forms are keyboard-first from the start, using the keys GA already uses:
  - type to narrow; ↑ and ↓ to move;
  - Enter to accept and move on; Esc to step back or close the top pop-up;
  - Alt+C to create a GA master on the spot.
- **In the line grid,** Enter moves across a line and then down to the next. A blank item ends the item section.
- Keyboard work on the rest of GA stays parked as its own job, after the navigation redesign.

### 8.17 Tally import: party addresses

- The existing Tally ledger import also reads each party ledger's mailing details: address lines, state, PIN and GSTIN, and more than
  one set where Tally has more. These become proposed party addresses, reviewed like the rest of the import.
- **Not in this build:** importing Tally's stock items, or its pending sales orders at go-live. Both need Tally's items matched to
  ERP products first (§10).
- **Imported numbers (§8.11):** sales invoices, rent included, and credit notes keep Tally's own number. Debit notes and every
  other voucher take GA's default numbering, never a set series', with Tally's number as the reference.
  - A sales invoice or credit note whose number GA's books already hold isn't imported.
  - One dated on or after the switch is imported with a warning.
- **Not in this build either:** bringing Tally's IRNs and e-way bill numbers into GA's registers. GA requests none for an imported
  voucher.

### 8.18 Rights, audit, periods, concurrency and the ERP integration

- **Rights,** as the bill forms today:
  - `view` to see orders, documents and registers;
  - `enter` to type and change them, and to make dispatch updates;
  - posting and approval as GA's vouchers do;
  - the ledger (masters) right for item defaults, overrides, ledger rules and party addresses;
  - department-limited logins as today's bill forms.
- **Audit:** each of these goes into GA's audit trail, with who, when, before and after:
  - every create, change, close, reopen and cancel of an order or an order line;
  - every dispatch update;
  - every change of item defaults, overrides, ledger rules, party addresses or the bank details as printed.
- **Periods:** posting respects period locks as today. Orders sit in no period. A dispatch update changes no figure, so a locked
  period doesn't stop it.
- **Concurrency.** The pending figure a posting warns on is the true one.
  - A posting reads the order lines it bills under a lock, so two postings of the same order line can't both miss each other.
  - An order edit and a posting of the same line take turns.
- **Book walls:** every new row carries `book_id`, and composite keys keep it in its own book.
- **The ERP integration in the same book.** Turning on an integration source that posts the ERP's sales invoices, purchase bills or
  goods receipts into a book that has GA's own entries of that kind warns that the same sale or purchase would be booked twice, and
  needs an admin to confirm. The same warning comes the other way, on the first own entry of that kind in a book where such a source
  is on. The Gateway's "What needs you" shows a problem when a period has both.

### 8.19 Migration and test data

- **One new GA migration** (e.g. `…_ga_trade.sql`), built in the house pattern of §6.
- **No ERP migration.** The ERP's tables are read, never written.
- **Tests and the preview use made-up data only,** including made-up ERP customers, products, materials and bank details in the local
  preview. The Tally export never enters the repo, the tests or fixtures.

---

## 9. Left to the builder

- **Data layout:** table and column names (proposed above), indexes and the shape of the pending query (a view or a function).
- **Interface:** route shapes, component structure and how the line grid is built.
- **Row writer:** whether the save routes write the rows or a shared helper does, as long as there is one writer in the same
  transaction.
- **The duplicate-IRN check:** how GA tells an IRN is this invoice's (a lost answer to its own earlier request, or the IRP's record
  of the IRN), within the rule of §8.11.
- **Imported numbers:** how the import posts a voucher on Tally's own number, or on the default numbering while a series is set.
- **Prefill and the keys within a form,** inside the rules above.
- **Test layout.** GA's pure tests and pg tests are the pattern.

## 10. Before live (not part of this build)

1. **Fill the ERP's masters for what GA will bill:** customers, vendors, non-carton products (labels, leaflets, cups) and
   non-board materials (inks, chemicals, films, foils, consumables). This happens in the ERP's own screens, or through a reviewed
   loader. Any live write happens only on Anik's word.
2. **Load party addresses** from the Tally import, reviewed locally first.
3. **Set each book's settings:** the item kind defaults (HSN, unit, UQC), the item ledger rules, the "GST follows the goods" marks
   and the bank details as printed. Settle the UQC of the main carton unit; Tally has none set for it.
4. **Make the switch at the start of a month (§8.11):**
   - Import Tally's entries up to the day before, and review them.
   - In Setup › Numbering, set the date and the three series: sales invoices in Tally's text from one past Tally's last invoice,
     cancelled ones included, and GA's own credit-note and debit-note series, each with a prefix.
   - From that date, issue no invoices or notes in Tally.
5. **The ERP's own dispatch invoices:** decide whether the ERP keeps printing them once GA issues the tax invoices.
6. **Pending sales orders at cutover:** a reviewed import from Tally (Tally items matched to ERP products), or typed in.
7. **Ask the CA** about freight on an invoice whose goods carry different rates (§8.4).
8. **Connect the GSP** for the live IRN and e-way bills.
9. **Apply GA's migrations deliberately.**

## 11. Calls made in this design (each can be changed)

1. **The rows are written from the form at every save, by one writer, and freeze with it.** The form stays the record.
   *If wrong:* the rows become the record and the form's lines go, which is a larger change.
2. **A posted invoice is corrected by Cancel and re-enter (reversal plus replacement), never altered,** following GA's existing rule.
   Tally lets an accountant alter in place.
3. **After posting, audited dispatch updates may add or correct the transport details at any time,** and the bill-to and ship-to
   address and PIN while no IRN or e-way bill is active. Never a GSTIN, state, place of supply, line, amount or tax.
   *If wrong:* everything after posting is a reversal.
4. **Item lines can name products, materials or tools on either side.** Sales open on the party's own products, purchases on
   materials. Another customer's product warns, and isn't refused.
5. **HSN, unit and UQC come from the item's override, then the ERP item, then its kind's default.** These are book settings, with
   no tariff assumed in code. The GST rate stays with GA's rules.
6. **The item ledger rules replace Tally's voucher classes:** purpose × supply × rate → ledger.
7. **A charge ledger marked "GST follows the goods" takes the goods' rate.** With mixed rates it takes the rate of the largest goods
   line, with a warning. Anik's Tally invoices bill freight at the goods' rate.
   *If wrong:* freight takes its own SAC's rule.
8. **Party addresses live on GA's ledger, each with its own GSTIN and state, on both sides.** The bill-to's GSTIN is what an invoice,
   the IRN and GSTR-1 carry. The supplier address's GSTIN is what a bill and the ITC match carry.
9. **The order number is the customer's PO, typed.** A duplicate for the same party warns. There is no series and no order print.
10. **Pending counts only posted, unreversed invoices.** Drafts show as "on drafts", and credit notes don't reopen an order.
11. **Over-billing, a rate unlike the order's, and a line cut below what's billed all warn, and never refuse.**
12. **A note always names the invoice or bill it is against,** as today. A Tally-era invoice imported into GA can be named.
13. **Rent invoices number in the main sales series** until GA's numbering allows a second series per type.
14. **Three hard guards:** a Tally sales invoice or credit note whose number GA already holds isn't imported; GA keeps a
    duplicate's IRN only when it can tell the IRN is this invoice's; and GA requests no IRN or e-way bill for a voucher imported
    from Tally.
15. **Turning on an ERP integration source next to GA's own entries of the same kind warns about booking twice,** and needs an admin
    to confirm.
16. **Bank details print from their own text setting.** GA's bank accounts keep only the last four digits.
17. **Transport details prefill from the party's last posted invoice.**
18. **The print follows Tally's standard GST layout.** No sample of Anik's own printed invoice was available to match. With one, the
    layout can be matched to it.
19. **At the switch, sales invoices carry on Tally's numbers, and credit and debit notes start GA's own series.** GA refuses
    numbers that are only digits, and Tally numbers both kinds of note 1, 2, 3… in counts that share numbers.
    *If wrong:* for notes to carry on Tally's numbers too, GA would have to take digit-only numbers, and even then only one kind of
    note could, because Tally's two counts share numbers.
20. **An imported Tally voucher never takes a number from a series set in Setup › Numbering.** Sales invoices and credit notes keep
    Tally's own; debit notes and the rest take GA's default numbering, with Tally's number as the reference.
21. **Dates on the wrong side of the switch warn, and never refuse:** a GA document dated before it, and a Tally one dated on or
    after it.

## 12. Questions for Anik

None open. He answered the one question on 22 Nov: GA takes over invoicing mid-year, at the start of a month, carrying on Tally's
numbers (§2, §8.11).
