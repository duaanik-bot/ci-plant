# General Accounting: Tally's items, invoice lines and Sales Orders through the import (design, 27 Nov 2026)

**Status:** APPROVED by Anik on 27 Nov ("Approve it"), with his answers to the builder check's two questions ("Yes to both": §2,
§12). Nothing is built yet. The project never commits from a session, so this file isn't committed
either, and no remote database is touched. The work happens in worktree `feat/general-accounting`, against the local copies only.

**In one line:** GA's Tally import (Migration) learns the inventory side of a Tally export. That's the stock items, the item lines on
invoices, bills and notes, the invoice headers, and the Sales Orders. Every line then comes into GA as GA's own documents would: an
item line naming an ERP item, through the one bill form; orders become GA's own sales orders. Items the ERP lacks are proposed to the
ERP through its own draft route, as a separate checked list. GA itself never writes the ERP's lists.

**Not in this file:** no figures, party names or item names from the company's real books. The counts behind this design live in a
local note outside the repository (the project folder's `GA-tally-items-findings-2026-11-27.md`). The repository is public.

**Scope:** one Tally company, Colour Impressions, into GA's book CI. Its three exports are:
- **Masters:** all accounts masters (`Master.xml`).
- **Day Book:** every voucher with its dependent masters, stock items included (`Transactions.xml`).
- **Ledger report:** Tally's Ledger Vouchers report, used only to check the books (`Allledgers.xml`).

The other book, DP, has no Tally data here. A second Tally company later would bring its own item map, and its additions list would
be de-duplicated against this one's (§10).

**Builds on:**
- `2026-11-20-general-accounting-MASTER-design.md` §8.8: the Tally migration.
- `2026-11-21-ga-own-invoicing-design.md`, approved 23 Nov, and built: the documents layer, GA's sales orders, item lines, notes
  against an invoice's lines, and the switch from Tally.
- The 27 Nov load of the real books: the accounts-only import, its six fixes, and the local real-books copy.

---

## 1. Why

- **The ask.** On 27 Nov Anik gave three TallyPrime XML exports and asked for "all the data" in the system, "so that we can actually
  have our idea of working on it". Later the pure data goes to the live system ("export the pure data rather than impure data").
- **What happened first.** The first load brought in the accounts only. That's the masters, the 1 April openings and every voucher's
  ledger effect, all reconciled to Tally's own ledger report.
- **What's missing.** The books show money, but not what each document says: what was sold, how much, at what rate, under which HSN,
  against which order. Nor what is still pending on orders.
- **His follow-up.** Anik then asked for Tally's items, quantities and Sales Orders to be brought in too ("Yes, plan that").
- **The export holds all of it.**
  - Every item line names its stock item and carries its text, HSN, GST rate, quantity and unit, rate, amount and packages.
  - Each item line also carries the sales or purchase ledger it posts to.
  - A sales line names the Sales Order it bills.
  - The invoice header carries bill-to and ship-to, dispatch-from, transporter, vehicle, destination, the buyer's order reference,
    the payment due date, the IRN with its acknowledgement and signed QR, and the e-way bill.
  - The Sales Orders themselves are in the file too, as entries that never post.
- **Why through the import, and not a one-off script.** The same import does the live switch later (the own-invoicing design's
  §10), from the Migration screen, tested like the rest of GA.

## 2. What Anik decided

- **His standing brief for GA's documents (21 Nov):** GA "uses the ERP's masters completely, with no masters re-created". Every item
  line names an ERP product, material or tool; GA never writes the ERP's masters (own-invoicing design §4, §5).
- **Items the ERP doesn't have (27 Nov, "Go with 2"):** they are added to the ERP's lists:
  - **in the real-books copy only, as a checked list.** Tally's cartons are matched to the ERP's own first; the doubtful matches are
    listed for checking, so nothing is duplicated.
  - **every line becomes a real item line,** and all the Sales Orders come in.
  - **the live ERP gets nothing until Anik says so.** Later, on his word, the same reviewed list fills the live ERP. It would have to
    be filled before going live anyway (own-invoicing design §10 item 1).
- **The whole scope, played back and accepted (27 Nov, "Looks right"):**
  - the ERP's lists copied into the real-books copy, read-only, with their ids kept;
  - parties linked by GSTIN first, then name, with the missing ones added like the items;
  - finished goods matched to their customer's products, boards to the ERP's board materials, and the rest to materials;
  - a missing carton, label or cup becomes an ERP draft product, and a missing ink or plate a new material;
  - every invoice, bill and note re-imported through GA's own invoice form, with its lines and header, including Tally's IRN and
    e-way bill numbers (no new request);
  - expense lines on purchase bills stay ledger lines, and credit notes point at the invoice lines they adjust;
  - the Sales Orders become GA's own orders, each invoice line tied to the order line it billed, so pending is right as at the
    export's last day.
  - **Limits he accepted:** no stock moves. Sales lines that bill an order placed before the export's first day keep the order number
    as text, and those orders aren't tracked; a Tally "Sales Order Outstandings" export would bring them in later. Nothing reaches
    the live ERP until he says so.
- **How it's built (27 Nov, "Go with 2", §7):** GA's own Tally import learns items and orders. Items are matched like today's ledger
  matching: proposals, the doubtful ones flagged, choices remembered. The ERP additions are a separate checked list, loaded through
  the ERP's own draft-product route.
- **GST ledgers (27 Nov, "Yes to both"): split.** GA adds an Input ledger beside each of Tally's three: Input CGST, Input SGST and
  Input IGST. Purchases' GST goes there. Tally's three keep the sales side, the 1 April openings and the GST payments, as Tally had
  them. Each pair adds up to Tally's one ledger (§8.8).
- **Unchecked drafts (27 Nov, "Yes to both"): go ahead now.** In the real-books copy, anything not yet checked comes in as an
  unchecked draft, so the real books work fully today. The checking happens on the screen when convenient. Only checked rows ever
  reach the live ERP (§8.6).
- **Standing rule:** warn, don't refuse. Unusual input gets a clear warning and goes ahead, unless the books would be wrong.

## 3. Goals

1. **Each document says what Tally's says.** An imported sales invoice, purchase bill, credit note or debit note carries its lines:
   - the item, as an ERP item;
   - text, HSN, UQC, quantity, unit, rate, amount and packages;
   - its GST rate.

   Its header carries:
   - bill-to, ship-to and dispatch-from;
   - transporter, vehicle and destination;
   - the buyer's order reference and the payment due date.

   It shows and prints as GA's own invoice of the same kind would.
2. **The books don't move.** The accounting entry of every imported voucher is exactly what today's accounts-only import posts: the
   same ledgers, the same amounts, the same bills. The one deliberate exception is GST on purchases, which posts to the Input ledger
   beside Tally's (§8.8). The reconciliation to Tally's ledger report stays as it is today, with each pair compared as one ledger.
3. **Orders.** Tally's Sales Orders become GA sales orders with their lines. Each imported invoice line names the order line it
   billed, so GA's pending (ordered − billed − closed short) equals what the file says is pending.
4. **Notes against lines.** Each imported credit or debit note names the invoice or bill it adjusts, and each of its lines the
   document line of the same item.
5. **E-invoice and e-way bill as made in Tally.** The IRN, its acknowledgement number and date, the signed QR and the e-way bill
   (number, date, valid up to, vehicle) are recorded on the imported invoice. GA's guard against a second request for an imported
   document stays.
6. **Items matched, not duplicated.** Every Tally stock item an entry uses is mapped once:
   - to an existing ERP product, material or tool;
   - or to the ERP additions list;
   - or, for a service or freight entered as an item, to a GA ledger line.

   The proposals rank the likely matches, flag the doubtful ones, and make a person's checking fast. The choices are remembered.
   In the real-books copy, an unchecked addition may duplicate an ERP item until it's checked (§8.6). None reaches the live ERP.
7. **Parties linked.** Every Tally party on an item document is linked to its ERP customer or supplier. One the ERP lacks goes on the
   additions list.
8. **The additions list.** One list of what the ERP lacks, each row with what the ERP needs:
   - customers and suppliers;
   - products as draft masters under their customer;
   - materials with category, unit and HSN.

   It's checked by a person and loaded by an ERP-side loader through the ERP's own routes: the draft-product function, and the
   masters' own inserts. Now into the real-books copy; into the live ERP only on Anik's word.
9. **Re-runnable.** Re-importing the same file posts nothing twice, orders included, as today's import is idempotent by Tally GUID.
10. **The real-books copy rebuilt with all of it,** by the local loader, from the three files.

## 4. Non-goals

- **No stock.** Item lines never move stock quantities or value, as the own-invoicing design §4 has it. Godowns, batches, opening
  stock, price lists and standard costs are not imported.
- **No orders from before the export's first day.** A sales line billing one keeps the order number as text; GA tracks no such order.
  A Tally "Sales Order Outstandings" export, as at that day, can be added later as its own import.
- **No IRN or e-way bill requests** for imported documents, live or test.
- **No write to any live database** in this build: neither the live ERP's lists nor live GA. The additions loader runs against the
  local real-books copy only. Live comes later, on Anik's word.
- **GA never writes the ERP's tables** in its own code. The additions loader is an ERP-side tool, separate from GA's import.
- **Tally's other inventory vouchers** are not imported: delivery notes, receipt notes, stock journals, rejections, purchase orders.
  Tally's books don't use them.

## 5. Anti-goals: these would make it a failure even if it works

- An imported voucher whose accounting entry differs from what the accounts-only import posts for the same Tally entry, other than
  its GST moving to the Input ledger (§8.8).
- An invoice whose lines say something different from its accounting entry (own-invoicing anti-goal, kept).
- A Tally carton the ERP already has (under another name) added to the ERP as a new product. The matching must make the existing one
  the easy choice, and every addition is checked by a person before it reaches the live ERP.
- A pending order quantity different from Tally's.
- An IRN or e-way bill GA keeps that belongs to another document, or a second request for a document Tally already e-invoiced.
- A hard stop where Tally lets the accountant go on: an item line with no matching ERP item, an order over-billed, a rate unlike the
  order's. Each gets a warning instead (house rule).
- Real company data (party or item names, figures) in code, tests, fixtures or this repository.
- Anything written to a live database without Anik's word in that session.

## 6. Constraints

- **Public repository.** Tests and samples use invented data only. Real exports are read on Anik's Mac only.
- **The live ERP is read only through the sanctioned read-only connection.** That's `~/.config/ci-erp/live-db.env`, the session
  pooler, and a read-only transaction that Postgres itself enforces, as `live-preview-server.mjs` does. Nothing is written there.
- **The bill form stays the one posting path** for documents with lines. One writer turns the form into its row tables
  (own-invoicing design §8.1).
- **A route's writes take only its transaction's `qc`/`oc`** (one pooled client on Vercel). An import commits in batches the browser
  repeats, as today (`GA_MIG_COMMIT`).
- **The ERP's masters have shapes of their own.**
  - **A product:** needs a customer and a board material. A draft product takes the next code in its customer's series, sits on the
    placeholder board and is marked spec-incomplete (`createDraftProduct`, `server/src/artwork-masters.js`). The ERP's Drafts screen
    lists every draft product for someone to confirm.
  - **A customer:** needs a segment (pharma or FMCG).
  - **A material:** needs a category (board, ink, foil, adhesive, laminate, other, trading).
- **Tally's names and the ERP's differ** for most cartons (counts in the local note). Automatic matching will be confident for a
  minority. Everything else needs a person who knows both, and a screen that makes that fast.
- **Warn, don't refuse;** no commits from a session; no deploys.

## 7. Approaches considered

1. **A one-off loader outside the app.** Scripts on the Mac read the item lines and orders, write the missing parties and items
   straight into the copy's ERP lists, and post every invoice and order through GA's API as a person would. The lists to check would
   be spreadsheets.
   - For: about a day, and nothing in the app changes.
   - Against: nothing reusable for the live switch, which would become a script run against live. It's untested by the app's tests,
     and nobody can check it on a screen.
2. **GA's own Tally import learns items and orders; the ERP additions stay a separate checked list (picked).**
   - Migration reads Tally's items, item lines, headers and orders; maps items like ledgers; imports documents through the bill form
     and orders as GA's orders; tested like the rest of GA.
   - The ERP additions are produced as a list, checked, and loaded by an ERP-side loader through the ERP's own draft route.
   - For: the same screen does the live switch, every step is tested, and GA never writes the ERP.
   - Against: a proper build, and two steps (the ERP list first, then the import).
3. **GA creates the missing ERP items itself during the import.**
   - For: one step instead of two.
   - Against: it breaks the rule that GA never writes the ERP's masters. Dropped.

**Anik picked 2** ("Go with 2", 27 Nov).

---

## 8. The design

### 8.1 The pieces, in the order they run

```
 Tally export (Masters + Day Book)          live ERP (read only)
        │                                         │ 0. copy its lists in (real-books copy only; ids kept)
        ▼                                         ▼
 1. Masters import (as today) ── party links proposed against the ERP's customers and suppliers
 2. Items import (NEW): stock items, stock groups, units ── item map proposed against the ERP's products / materials / tools
        │   a person checks the map on Migration › Items (keyboard-first)
        ▼
 3. ERP additions list (NEW): every party and item mapped "add to the ERP", with what the ERP needs
        │   checked by a person ──► ERP-side loader (draft products, materials, customers, suppliers) ──► the ids come back
        ▼                                                                       into the item and party maps
 4. Openings (as today)
 5. Orders import (NEW): Tally's Sales Orders ──► GA sales orders and their lines
 6. Day Book import (extended): sales, purchase, credit and debit notes with item lines and headers ──► through the bill form;
        invoice lines tied to order lines, note lines to document lines, IRN / e-way bill recorded; every other voucher as today
 7. Reconciliation: the accounts as today, plus quantities and amounts by document, plus pending by order line
```

Steps 1, 4 and 6 exist. Steps 2, 3 and 5 are new, and step 6 gains the inventory side. Step 0 is a local tool for the real-books
copy only: on the live system the ERP's lists are already there.

### 8.2 What the reader keeps from Tally (`client/src/lib/general-accounting/tally-xml.js`)

Today the reader keeps vouchers, ledgers, groups and voucher types, and only counts stock items, stock groups and units. It gains:

- **Stock items:**
  - name, GUID, stock group (PARENT), stock category, base unit and description;
  - the HSN and GST rate where the item or its group sets them;
  - its aliases and part number where Tally has them, which are the likeliest bridge to an ERP product's codes.
- **Stock groups:** name, parent, HSN and GST rate.
- **Units:** name and UQC (GSTREPUOM).
- **On a voucher's inventory entry:**
  - stock item and line text (every BASICUSERDESCRIPTION, in order);
  - HSN (GSTHSNNAME) and GST rate by duty head (RATEDETAILS);
  - billed quantity with its unit, actual quantity, rate per unit, amount and packages;
  - the order it bills (BATCHALLOCATIONS: ORDERNO, ORDERDUEDATE; Tally's "Not Applicable" means none);
  - and its accounting allocation, which is the ledger line it posts. That allocation is what today's reader already reads.
- **On a sales, credit-note or purchase header:**
  - **parties:** buyer name and address, the consignee's name, address, GSTIN, state and PIN, and the dispatch-from name and PIN;
  - **shipping:** transporter (BASICSHIPPEDBY) and its id, vehicle (BASICSHIPVESSELNO), final destination;
  - **references:** buyer's order reference (BASICORDERREF) and date, reference and its date, payment due date;
  - **e-invoice and e-way bill:** the IRN with its acknowledgement number, date, signed QR and cancelled flag, and the e-way bill
    (EWAYBILLDETAILS: number, date, valid up to, vehicle, distance, places and PINs).
- **On a voucher's ledger entry** (an expense or freight line), it gains the GST rate by duty head, HSN/SAC and taxability where Tally
  puts them on the entry. Where the entry has none, it gains the ledger master's own GST settings: rate, HSN/SAC and applicability.
  The real export carries them on about half its expense lines, and on the ledger masters for most of the rest.
- **A Sales Order** is read as the voucher it is today (type Sales Order). It's no longer only skipped: the orders import takes it.

The amounts keep today's rules: Tally's third decimal is read to the paisa, and a voucher's leftover paise go on its round-off line.
An inventory entry's amount is the same figure as its accounting allocation's, so the two stay equal by construction. What the reader
can't read is said on the record, as now (problems are errors, notes are warnings).

### 8.3 The ERP's lists in the real-books copy (step 0, local only)

- **What it is.** A local tool beside the loader, not GA code. It reads the live ERP through the sanctioned read-only connection
  (§6) and writes the real-books copy's own Postgres.
- **What it copies:**
  - customers, suppliers (vendors), materials and products;
  - the dies, plates, blocks and shade cards (tools);
  - what those rows need to stand, so their foreign keys hold.
- **Ids are kept as they are on live.** So every link GA makes to an existing ERP item (a confirmed match) holds on the live system
  unchanged.
- **Columns GA never reads may be left empty** where their own references aren't copied (a product's machine, say). The builder lists
  them.
- **Re-runnable:** a second run refreshes the copy, and touches nothing GA made.
- **On the live system** this step doesn't exist.

### 8.4 Parties (step 1, extended)

- **Proposals as today, against the copied lists.** The masters import already proposes each Tally party ledger's link to an ERP
  customer or supplier: by GSTIN first, then by name (`gaErpParties` and the parties mapping). In the real-books copy it now proposes
  against the copied lists.
- **A party ledger used on an item document must be linked,** because an item line's picker and the ERP product's owner both go by
  it.
- **Several Tally ledgers for one company** (one per state, say). GA links one ledger to one ERP party per book
  (`ga_ledgers_party_key`). So the ledger whose GSTIN matches the ERP customer is linked, and its siblings (same PAN) stay unlinked.
  Their item lines still come in: the form needs a party's ledger, not a link. An imported entry gets one note instead of a warning
  per line. When the ERP later keeps a customer per state, the siblings can be linked then.
- **The two more ways out.** Next to the existing "link to …" and "leave unlinked", a party gains:
  - **"add to the ERP" (new):** the party goes on the additions list (§8.6) with its name, GSTIN, state and, for a customer, a
    proposed segment;
  - **"leave unlinked, item lines as ledger lines" (new):** for a party that will never be an ERP customer.

### 8.5 Items and the item map (step 2)

**The items import.** A new import purpose, `items`, stages Tally's stock items, stock groups and units from the Day Book file (they
are its dependent masters) or from a masters file.

Each stock item gets one decision, kept in GA's existing map store `ga_import_maps` under a new kind, `item`, by its Tally GUID. The
choices are remembered for the book, like ledger and group maps today. The four decisions:

| Decision | What it means |
|---|---|
| **match** `{ item_source, item_id }` | An existing ERP product, material or tool. |
| **add** | Goes on the additions list (§8.6). Becomes a match once the ERP-side loader returns the new item's id. |
| **ledger line** | A service, freight or charge entered as an item in Tally. Its lines come in as GA ledger lines, flagged "an item the ERP doesn't have yet" only when the person says so. |
| **unmapped** | Nothing decided yet. Its lines come in as flagged ledger lines with their text, HSN, quantity and rate kept, and a warning. |

**Proposals, best first.** Each item is matched only against the ERP items of the right kind:
- **Finished goods:** against the products of the ERP customer its parties link to. Tally keeps a stock category per customer, and the
  parties it was sold to say the rest.
- **Boards:** against the board materials, by GSM and sheet size read from the names.
- **Everything else:** against the materials, then the tools.

The ranking uses:
- an exact code (an ERP product's code, party item code or internal carton code inside Tally's name, aliases or part number);
- then the numbers in the name (strength, pack, size);
- then word overlap.

**One decision per Tally item, even for a generic item** (a cup sold to several customers). Lines for customers other than the
mapped product's own keep today's `item_other_customer` warning; it's a warning, never a refusal. An "add" for a generic item proposes
its draft under the customer who bought it most, for the checker to change.

**What a proposal says.** Each one says why it was made. A proposal is **confident** (one clear candidate, say an exact code or
strong word overlap with matching numbers), **doubtful** (several close candidates, or a weak best) or **none**. Nothing is matched
silently: the person confirms each one, but confident ones can be confirmed all together with one key.

**Migration › Items, the checking screen** (keyboard-first, as the ledger mapping is):
- **The list:** one row per Tally item used in the period, the most-used first. Each row shows the item, its group, its unit, where
  it's used and how often, and the proposal with its reason.
- **The keys:** **Enter** takes the highlighted candidate. **↑/↓** moves through the candidates. Typing searches all the ERP's items.
  **A** marks "add to the ERP"; **L** marks "ledger line".
- **What stands out:** doubtful rows first, then none, then confident, each with a count.
- **The remembered map:** every choice is saved as it's made and is audited (who and when). Re-running the import reuses it, and so
  will the live switch.

**Why the screen matters.** On the real books, most cartons are named differently in Tally and in the ERP (counts in the local note).
The screen is the work, not a formality.

### 8.6 The ERP additions list and the ERP-side loader (step 3)

**The list.** Migration › Items and the party mapping produce one list of everything marked "add". It downloads from Migration as a
file and shows on screen. Each row carries what the ERP needs, proposed from Tally:

| Row | What it carries |
|---|---|
| **Customer** | name, GSTIN, state, and a segment proposed from the Tally group (pharma unless the group says FMCG), for the checker to confirm |
| **Supplier** | name, GSTIN, state |
| **Product (draft)** | its customer (a linked or to-be-added customer), name (Tally's), party item code where Tally has one, product type (carton, label, shipper label, leaflet, or none, proposed from the Tally group) |
| **Material** | name, category (proposed from the Tally group: ink, board, foil, adhesive, laminate or other), unit, HSN |

Every row also carries the Tally GUID it comes from.

**The ERP-side loader.** A small tool in the ERP's own server code (not GA's), run from the command line by an admin. It takes the
checked list and creates each row through the ERP's own route:
- **products** through `createDraftProduct`, tagged `draft_source 'tally:<GUID>'`, so the ERP's Drafts screen lists them for the
  team to confirm and complete (board, colours, die);
- **customers, suppliers and materials** through the ERP masters' own insert rules.

It writes back a result list: Tally GUID → the new ERP id, which Migration takes in to turn every "add" into a match.

**Its safety rules:**
- It refuses a live database unless told so explicitly for that run.
- It's re-runnable: a row already created is found by its tag, never made twice.

**In this build** it runs against the real-books copy only. On the live system it runs only on Anik's word, with the same checked list.

**Unchecked, in the copy (Anik, 27 Nov).** The copy doesn't wait for the checking:
- **An item or party with no checked decision** comes in as it stands, marked unchecked:
  - a confident proposal is used as proposed (call 19);
  - anything else is added: an item as a draft product under its customer or as a material with its proposed category, and a party
    as a customer or supplier.
- **The import treats an unchecked choice like a checked one,** so every line is a real item line today.
- **Checking later.** Migration › Items and the party mapping show the unchecked rows first. Parties are checked first, since the
  items' proposals go by them. A changed choice doesn't touch documents already posted, which are never edited: it takes effect when
  the copy is rebuilt (§8.13).

**What goes to live, and what doesn't.** Only checked rows go to live. The ERP-side loader's live run leaves every unchecked row out,
and the live switch shows an unchecked choice as undecided.

### 8.7 Orders (step 5)

**A new import purpose, `orders`,** stages the Day Book file's Sales Order entries. Cancelled ones are left out, as today.

**One GA order per party and order number.** Tally tracks what's pending by order number, so two entries carrying one number for one
party are one order. Each order takes:
- **header:**
  - the mapped party ledger and the number (Tally's order number, which is the customer's PO);
  - the earliest entry's date, and the earliest of the lines' due dates as its default due date;
  - Tally's reference, and the narration;
- **lines,** one per inventory entry, in date then line order:
  - the item (from the item map), and Tally's line text;
  - quantity, unit and UQC, rate and amount, HSN;
  - the GST rate, for display only, and the line's own due date.

**How it is made.** Orders are made with GA's own order rules (`gaCreateOrder`'s checks), status open. Billed and pending are then
worked out, never stored, from the invoice lines step 6 brings in. No order is closed short from Tally: the data has none. An order
billed in full shows as Billed.

**Lines whose item can't come in.** A line whose item is still unmapped can't be an order line, because order lines are items only.
It is left out with a warning, and the order is made from its other lines. An order with no line it can take isn't made, and that is
said too.

**Found again on a re-run.** `ga_sales_orders` gains a source pair, `source_type 'tally'` and `source_key` (the party's Tally name and
the order number, normalised), unique per book. A re-run finds the order and makes nothing. The entries' GUIDs are kept on the order,
so a later export that changed it in Tally is said ("changed in Tally since it was imported"), never applied silently.

**Order of steps.** Orders come in before the Day Book, so an invoice line can name its order line.

### 8.8 Documents with lines (step 6)

**Which entries.** Sales (rent included), purchase, credit-note and debit-note entries come in through GA's bill form, as GA's own
documents would. A ledger-only one (an expense-only purchase bill, a rent invoice) comes in with ledger lines only. Every other entry
comes in as today. The kinds:

| Tally entry | Bill form kind |
|---|---|
| Sales | sales invoice |
| Credit Note | credit note |
| Purchase | purchase bill |
| Debit Note, party a creditor | vendor debit note |
| Debit Note, party a debtor | customer debit note |

**The form, from the staged row:**
- **Party:** the mapped party ledger, the date, Tally's narration.
- **References:**
  - **The bill's name is Tally's own.** The party's New Ref name becomes the form's bill reference, so later receipts and payments
    that settle it by that name find it, as they do today. That's the invoice number on a sale; on a purchase, normally the supplier's
    bill number.
  - When a purchase's New Ref name differs from the supplier's bill number (REFERENCE), the bill keeps the New Ref name and the
    supplier's number is kept as the reference, with a note.
  - Tally's own reference on a sale goes in `other_references`.
  - The supplier's bill date (REFERENCEDATE) is `bill_date`.
  - the payment due date, from Tally's due date of payment, else the bill allocation's.
- **Where and to whom:** place of supply and supply type from the party, as the form works them out today.
- **Addresses** from the header, through `gaCleanAddress`:
  - sales: `bill_to` (the buyer), `ship_to` (the consignee) and `dispatch_from`;
  - purchase: `supplier_address`.
- **Details,** into `GA_DETAIL_KEYS`:
  - `buyer_order_no` and `buyer_order_date`;
  - `dispatched_through` (Tally's "shipped by"), `transporter_id`, `vehicle_no`, `transport_mode` and `distance_km` (from the e-way bill
    block), `destination`.
- **Lines:**
  - **Each inventory entry is an item line:**
    - the item from the item map, and the description (Tally's text lines, joined);
    - `hsn_sac`, `qty`, `unit` (Tally's), `uqc` (the unit's UQC, else GA's defaults), `rate` and the amount;
    - `tax_type`, `gst_rate` (the IGST rate, or CGST + SGST) and `packages`;
    - `ledger_id`: Tally's own accounting allocation, so the line posts exactly where Tally posted it, whatever GA's item ledger rules
      say;
    - on a sales invoice, `order_line_id` (§8.7, found by party, order number and item);
    - on a note, `against_line_id` (§8.9).
  - **An unmapped item** comes in as a ledger line with `erp_missing: true`, its text, HSN, quantity and rate kept.
  - **The voucher's other ledger entries** come in as ledger lines with their amounts and GST, as Tally had them: an expense on a
    purchase bill, or freight charged as a ledger. The party, the GST lines and the round-off are the exceptions.
- **Round-off:** on with Tally's round-off ledger when the entry has one; off when it hasn't.

**"As in Tally": the import's own way into the form.** It's a server-side option of the migration commit. It is never a field of a
request body, so no person's form can set it.
- **Identity.** The entry carries `source 'import'`, `source_type 'tally'`, `source_key` (the GUID), the fingerprint, and on a sale
  `issued_number` (Tally's number). Today `gaArapSpecOf` leaves these out and `gaArapCreateEntry` saves as `'ui'`. With this
  option, an imported form is "imported" everywhere an imported voucher is: numbering, the IRN guard, re-runs.
- **Amounts as given.** A line's amount is Tally's. Quantity and rate are kept as Tally had them; a difference between quantity ×
  rate and the amount is a note, never a change.
- **Tax as given.** GST is still worked out per line. Then any difference from Tally's tax ledger amounts, head by head, is put on
  the largest lines' tax rows. A difference of a paisa or two is said as a note. More than ₹1 means the form can't say what Tally
  says, and the entry falls back (below).
- **Rates as given.** Each line's rate is Tally's, taken as confirmed. GA's dated rate rules aren't needed, and there's no warning
  per line; one note per entry says the rates are Tally's.
- **No own-entry side effects.** An imported form is not "an own entry": no `before_switch` warning, no double-booking check, no
  attention chip.
- **Posting.** It posts as today's import does: submitted in the committing Approver's name.

**The check, and the fallback.** After the build, the entry's accounting lines (ledger, debit, credit, bill refs) must equal the plan
the import makes for the same row as a plain voucher (`gaMigCheckVoucher`), the GST split below included. If they don't, the row comes in as today, a plain voucher with the
accounts only, and the difference is said. The books never move.

**The other cases that fall back the same way, each said on its row:**
- a party line whose bills don't fit the form's single bill: an Agst Ref on a purchase or a sale (settling an advance, say), two
  New Refs, a New Ref beside an Agst Ref, or a note against two invoices. In the real export that's a few dozen entries, mostly
  purchases;
- a party that isn't a party's ledger (a cash sale);
- a note whose invoice or bill isn't in the books;
- a purchase bill with no supplier bill number;
- a TDS or TCS line the form can't carry from Tally;
- anything else the form refuses.

**An order line billed by an invoice that fell back.** GA counts as billed only the lines of posted documents that have rows, so
pending would be too high. The import closes that order line short instead, by the quantity Tally's line billed. The reason names the
invoice ("billed by CI/26-27/0123 in Tally, which came in without its lines"). Closing short is audited and can be undone, and the
reconciliation lists it.

**GST ledgers: split (Anik, 27 Nov).** The form posts GST to the book's tax-role ledgers: output on sales, input on purchases. Tally's
books often keep one CGST, one SGST and one IGST ledger for both directions, as these do. So:
- **The masters import splits a single GST ledger.** A ledger under Duties & Taxes whose name gives a GST head but no direction
  ("CGST", not "Input CGST") takes the output role. An Input ledger is added beside it, in the same group, with the input role. That's
  said as a note on the masters import. A re-run finds the Input ledger by its role and never makes it twice.
- **Purchases' GST goes to the Input ledger.** A purchase bill's and a vendor debit note's GST post there, through the form and in the
  plain voucher of an entry that falls back, so the input credit sits in one place.
- **Everything else stays on the ledger Tally named:** sales, credit notes and customer debit notes (the output side), journals, GST
  payments and the 1 April openings.
- **The 1 April balance stays as Tally had it.** Moving any input credit inside it to the Input ledger is a journal for the CA, not
  the import.
- **The reconciliation pairs them.** The ledger reconciliation and the loader's check against Tally's ledger report compare Tally's
  one ledger with the pair's total.
- **More than one single ledger for a head** (one per rate, say) isn't in these books. There, the entries using them fall back, said on
  each row.

**A small fix in the lookup.** GA's item lookup gains the ERP's `'trading'` material category, which `GA_ERP_MATERIAL_CATEGORIES` lacks
today.

### 8.9 Credit and debit notes against document lines

- **A credit note** names the GA sales invoice whose number (`issued_number`, Tally's) is the note's Agst Ref bill name, for the same
  party, as `against_voucher_id`.
  - Each note line names the invoice line with the same item as `against_line_id`: the first one not yet fully noted, in line order.
  - A value-only line (no quantity) is a value line, checked by `note_over_value`.
  - Place of supply and GSTIN follow the invoice, as today.
- **A vendor debit note** names the purchase bill whose supplier bill number is its Agst Ref name, for the same party.
- **A note whose document isn't found** (dated before the books, or not imported) falls back (§8.8).

### 8.10 E-invoice and e-way bill as made in Tally

**What is recorded.** For each imported sales invoice or credit note Tally e-invoiced, whether it came in through the form or fell
back to a plain voucher:
- **IRN:** a `ga_einvoices` row: IRN, acknowledgement number and date, signed QR, and status (active, or cancelled when Tally says
  so);
- **e-way bill:** a `ga_ewaybills` row: number, date, valid up to, and transport (vehicle, mode, distance).

**How.** Each row hangs off a "made in Tally" `ga_gst_requests` row. Its provider is `tally`, its operation is a record, its status is
accepted, and nothing is sent. Its mode is the one Tally's documents were made in (the live portals). The append-only guard stays.

**Guarded.** Every operation that would reach the portal is refused with `GA_GST_DOC_IMPORTED` for a recorded row, as generating one
already is for an imported voucher: cancel, fetch, extend and change vehicle. Today only generating checks `gaWhyNot`.

**Shown.** The entry's view and the printed invoice read these rows already, so an imported invoice shows and prints its IRN, its QR
and its e-way bill.

### 8.11 Numbering, re-runs and idempotency

- **Numbers, as today.** Imported sales invoices keep Tally's number as `issued_number`. Notes and bills take GA's default numbering,
  with Tally's number as their reference (own-invoicing ruling R1). The clash guards (`NUMBER_TAKEN`) stay.
- **Re-runs:**
  - documents are found again by their GUID, as today: a form's voucher carries the same source pair;
  - orders are found by their source key;
  - a recorded IRN or e-way bill is made once per voucher.
- **The real-books copy is rebuilt from nothing** (§8.13). So the accounts-only vouchers of 27 Nov are not converted in place;
  posted vouchers are never edited.
- **On the live system,** the switch's rules (own-invoicing §8.11) apply unchanged.

### 8.12 Reconciliation (step 7)

The import's reconciliation keeps today's two parts:
- voucher counts by type;
- each ledger's debits and credits, file against books.

It gains:
- **By document:** for each imported invoice, bill or note, the item lines' count, quantities and amounts in the file against GA's
  lines, with every difference named.
- **By order line:** ordered, billed and pending in the file (pending worked out from the file's own invoice lines) against GA's
  pending.
- **Items:** how many lines came in as item lines, and how many as flagged ledger lines (unmapped items), by item.

The loader's own check against Tally's ledger report (27 Nov) stays as it is, with each GST pair taken as one ledger, and must still
come out the same.

### 8.13 Rebuilding the real-books copy (the local loader)

The loader in `~/.local/share/ci-erp/ga-real-books-loader/` (outside the repository) gains steps 0, 2, 3 and 5. It rebuilds the copy
from nothing in this order:
1. ERP lists copied (step 0).
2. Masters and party links (step 1).
3. The items import, with the item map applied from the checked map file.
4. The ERP additions loaded into the copy (step 3), with their ids taken back.
5. Openings (step 4).
6. Orders (step 5).
7. The Day Book (step 6).
8. Reconciliation (step 7).

The person's choices (party links, item map, additions checked or not) are kept in a file beside the loader. The loader reads them
out of the copy before it starts again, so a rebuild never loses them. A rebuild does replace anything else entered in the copy by
hand, so it runs only when Anik says so (call 20).

### 8.14 Tests and samples

- **Invented samples only.** The repository's Tally samples (`docs/ga-samples/demo-tally-*.xml`) gain:
  - stock items, stock groups and units;
  - a Sales Order with two lines, and an invoice billing one line in full and one in part;
  - a header with consignee, dispatch, IRN and e-way bill;
  - a purchase bill with item and expense lines;
  - a value-only credit note against the invoice.
- **Pure tests:** the reader, the proposals and ranking, the additions list's rows, and pending from a file.
- **Database tests (`GA_PG=1`):**
  - an import posts the same ledger lines as the accounts-only import;
  - forms and rows match;
  - orders and pending;
  - notes linked to lines;
  - IRN and e-way bill recorded, and a request refused;
  - a re-run posts nothing twice;
  - the reconciliation's new parts;
  - the GST split: a purchase's GST on the Input ledger, both through the form and as a fallen-back voucher; a sale's on Tally's
    ledger; no second Input ledger on a re-run;
  - an unchecked choice used by the import like a checked one.
- **The ERP-side loader:** its own test against a test database. Drafts come out as `createDraftProduct` makes them, a second run
  makes nothing, a live URL is refused unless the run is told so, and a run told it's live leaves the unchecked rows out.

---

## 9. Left to the builder

- **Names:** table, column and function names. That includes the item (and, if wanted, party) kind of `ga_import_maps` with its
  target columns, the order source columns, and the "made in Tally" request's fields.
- **The proposals' scoring:** weights, thresholds and the words to ignore. The design fixes the order of evidence (code, numbers, word
  overlap), the three grades, and that nothing is matched silently.
- **The checking screen's layout,** within GA's keyboard rules (arrows, Enter, Esc, letters) and the existing mapping screen's look.
- **The additions list's file format** and the ERP-side loader's result file. How the loader is invoked, and its refusal of a live
  database unless told so for that run.
- **The exact wording** of every new warning, note and fallback reason. Each says what happened and what to do.
- **The upload limits** of the items and orders imports, within the existing ones.

## 10. Before live (not in this build)

1. The checked additions list is loaded into the live ERP on Anik's word, and the ERP team confirms and completes the draft products
   in its Drafts screen.
2. GA's migrations are applied deliberately, and the import is run on the live books from the Migration screen. The item map and party
   links are carried over: confirmed matches by ERP id (ids are the live ones), additions by the loader's result. Every choice is
   checked first: the live switch shows an unchecked one as undecided.
3. The live book's GST ledgers are split the same way, by the same masters import.
4. If wanted, Tally's "Sales Order Outstandings" export as at the switch, for orders placed before it.

## 11. Calls made in this design (each can be changed)

1. One GA order per party and order number, the way Tally tracks pending.
2. An order line whose item is still unmapped is left out with a warning; the order comes in from its other lines.
3. A document's lines post to Tally's own ledgers, whatever GA's item ledger rules say, so the books stay Tally's.
4. Amounts, tax and rates "as in Tally" for imported forms only, with a tolerance of ₹1 per entry. Beyond it, the entry falls back to
   today's plain voucher.
5. The fallback keeps the books right, at the cost of that entry's lines: a cash sale, a note without its invoice, a bill without the
   supplier's number, TDS or TCS on the bill.
6. Tally's IRNs and e-way bills are recorded as made in Tally, in the mode they were made in, and no portal operation is allowed on
   them from GA.
7. A missing customer's segment is proposed as pharma unless its Tally group says FMCG, for the checker to confirm.
8. A material's category is proposed from its Tally group.
9. The ERP-side loader lives in the ERP's server code, not GA's, and only an admin runs it from the command line.
10. The real-books copy is rebuilt from nothing rather than converted, because posted vouchers are never edited.
11. Customer debit notes and vendor debit notes are told apart by the party's side.
12. Ledger-only sales, purchase and note entries also come in through the form, with ledger lines only.
13. A bill's name is Tally's own New Ref name, so settlements find it. The supplier's number is the reference when it differs.
14. A party line whose bills don't fit the form's single bill falls back to today's plain voucher, rather than the bill form's party
    and settlement logic being changed.
15. An order line billed by a fallen-back invoice is closed short by that quantity, with the invoice named in the reason.
16. A company kept as several Tally ledgers: the ledger with the ERP customer's GSTIN is linked; the siblings stay unlinked, and their
    item lines still come in.
17. One item decision per Tally item. A generic item's draft is proposed under the customer who bought it most.
18. A ledger line's GST comes from the entry, else from the ledger master's settings, else none.
19. In the copy, an unchecked confident proposal is used as proposed, marked unchecked, rather than adding a duplicate; for a party,
    that means the same GSTIN or the exact name. Only a doubtful proposal, or none, becomes an unchecked draft. The reason: a draft
    product needs its customer, and the items' proposals go by the party's customer.
20. A choice changed after the import takes effect when the copy is rebuilt from nothing. The rebuild runs only on Anik's word,
    because it replaces anything else entered in the copy by hand.
21. The GST split is automatic for a ledger that names a head but no direction, with a note; there's no choice per ledger.
22. A purchase's and a vendor debit note's GST go to the Input ledger in a fallen-back plain voucher too, so the input credit sits in
    one place. Journals stay on the ledger Tally named.
23. The 1 April balance of Tally's GST ledgers stays where Tally had it; splitting it is a journal for the CA.

## 12. Anik's answers (27 Nov, "Yes to both")

1. **GST ledgers: split,** rather than keeping Tally's single ledgers (§2, §8.8). The cost he accepted: each pair adds up to Tally's
   one ledger, but neither alone equals it, so the ledger check pairs them.
2. **Unchecked drafts: go ahead now,** rather than waiting for the checking (§2, §8.6). The checking happens on the screen when
   convenient, and only checked rows ever reach the live ERP.

**A request, not a question:** Tally's "Sales Order Outstandings" report as at the export's last day, if it can be exported. It is the
only way to check GA's pending against Tally's own figure, rather than one worked out from the file.
