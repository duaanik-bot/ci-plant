# General Accounting — its own sales orders, and item-wise invoices and bills (Implementation Plan)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to
> implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. **This project forbids `git commit`**: no task commits,
> and every "commit" step of the skills is skipped (say so in the report). As in this worktree's earlier ledgers, BASE for every task is
> origin/main@89d40a97 with the uncommitted GA tree on top, and a task's review package is the diff of the worktree against a snapshot taken
> just before the task (`snap-task-N/` in the plan's workspace), never a git range.

**Goal:** GA gets its own sales orders and item-wise sales invoices, credit and debit notes and purchase bills — items and parties read
from the ERP's masters, never from or into the ERP's transactions — posted through GA's existing bill form, with the mid-year switch from
Tally, the IRN and e-way bill fed from the document, a Tally-layout print and the item-wise reports.

**Architecture:** The bill form (`ga_arap_forms.form`) stays the record. One writer (`server/src/ga-trade-rows.js`) rewrites two row tables
(`ga_arap_lines`, `ga_arap_details`) from the same cleaned, stamped form in the same transaction as every save, and a trigger freezes them
with the voucher. Sales orders are tables of their own; pending is computed from posted, unreversed invoice rows, never stored. Pure rules
shared by screens and server live in `client/src/lib/general-accounting/trade.js` (as `arap.js` is shared today).

**Tech Stack:** Node/Express, Postgres (local embedded; GA migrations replayed by `server/src/db.js init()`), React + Vite, `node:test`.

**Spec:** `docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md` (approved by Anik, 23 Nov 2026). Section numbers below (§8.4 …)
are the spec's.

## Global Constraints

- **Nothing ships.** No `git commit`, no `git push`, no deploy, no migration applied to a remote database. Local preview only.
- **The repository is public.** Every party, item, figure, GSTIN, PAN and bank detail in code, tests, fixtures and demo data is invented.
  Nothing from Anik's Tally export or his live data. No real payroll value anywhere.
- **GA never writes an ERP table** (`customers`, `vendors`, `products`, `materials`, `tools`, …) in production code. Tests may insert ERP
  rows as setup.
- Money is whole paise (`gaToPaise`/`gaFromPaise`), rates at most four decimals (`gaRateE4`, `gaArapUnitRateE4`), quantities at most three
  (`gaArapQtyE3`). Dates are `'YYYY-MM-DD'` TEXT with the format CHECK.
- Every new row carries `book_id`; a child points at its parent through `(id, book_id)`.
- **Warn, don't refuse.** A refusal only where the books, the record or the GST portal would be wrong: the frozen rows
  (`GA_POSTED_IMMUTABLE`), the three §8.11 guards, and a reference that would point at nothing.
- No tariff code or GST rate is assumed in production code (§8.3): defaults and rules are book settings. Tests and the demo use made-up values.
- **Migration house pattern** (§6): `set local lock_timeout = '1s';`, idempotent DDL only (`IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`,
  `CREATE OR REPLACE` triggers), no DML, RLS on for every new table, `anon`/`authenticated` revoked, the guarded realtime block listing every
  new table, the header lines `Mirrored locally by server/src/db.js init()` and `NOT applied to any remote database`.
- **Routes:** written `r.<verb>('/general-accounting/…'` at column 0 with the handler inline; `gaRequire(req, cap, bookId)` before `tx()`;
  the logic in a `ga-*.js` module taking `(qc, oc, …)`; every write appends its `gaAudit` row in the same transaction; handlers end
  `catch (e) { next(gaMapDbError(e)); }`.
- **Client code:** no `Object.hasOwn`, no `.at(`, no "sundry debtors/creditors" wording, no `localStorage`/`sessionStorage`.
- **Keys** (§8.16): type to narrow; ↑/↓ move; Enter accepts and moves on; Esc steps back or closes the top pop-up; Alt+C creates a GA master
  on the spot. Every key a new screen binds has a `GA_SCREEN_KEYS` row (`client/src/lib/general-accounting/keys.js`, slice tag `'S11'`) and
  its screen file in `SCOPE_FILES` (`server/src/ga-keys.test.js`).
- **Commands.** Pure: `cd server && node --test src/<file>.test.js`. Postgres:
  `cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/<file>.test.js`. Everything: `npm run verify` at the
  worktree root (it never boots Postgres; run the task's pg files by hand). Never `node --test src/` (it boots the API).

## Rulings this plan makes

Where §9 left a call to the builder, or the code showed the spec's wording would break something. The handoff lists them for Anik.

- **R1 — imported credit notes take GA's default numbering.** Tally numbers credit notes 1, 2, 3… in every company and year, and
  `ga_vouchers.number` is unique across the books, so a second book's (or year's) credit note 1 would clash with the first's and never
  import. The returns and the IRP already know an imported document by its reference (`gaDocNoOf`), which keeps Tally's number. So only
  **sales invoices** (rent included) keep Tally's number as their voucher number, which is what lets the sales series' top counter see them
  (§8.11). The clash guard checks sales invoices by voucher number, and credit notes by document number within the same book, type and
  financial year.
- **R2 — "imported from Tally"** for the numbering rule and the IRN/e-way bill guard means `source_type` in `GA_IMPORT_SOURCES`
  (`'tally'`, `'sheet'`): a spreadsheet import was issued elsewhere too.
- **R3 — the switch date** is `ga_arap_settings.own_invoicing_from`, written only by the admin switch route, together with the three series.
- **R4 — a duplicate's IRN is this invoice's** when (a) an earlier `irnGenerate` request for the same voucher subject and mode has status
  `'sent'` or `'failed'`, or `'accepted'` with `error_code = 'GA_NOT_KEPT'`; or (b) the IRN's signed QR in the IRP's 2150 details names
  this voucher's date, buyer GSTIN and total. The live GSP adapter (`ga-gsp/quicko.js`) isn't connected; when it is, its 2150 answer must
  carry the IRN's signed QR (from the IRP's Get IRN details) for (b) to work.
- **R5 — a posting's warnings** (the true pending of §8.18) come back on the posted voucher as `voucher.warnings`.
- **R6 — the QR on the print** uses `qrcode-generator` (MIT, no dependencies), loaded only by the print. Installing it downloads from npm:
  **the executor asks Anik before running `npm install`** (Task 22).
- **R7 — registers:** the item-wise sales register lists sales invoices; the purchase register lists purchase bills with their expense
  lines. Notes stay in the existing note registers.
- **R8 — items are stamped at every save:** each item line's code, name and party item code are written from the ERP master as it is at
  the save, so the frozen record says what the ERP said at entry. A line naming an item the ERP doesn't hold is a problem.
- **R9 — order links:** billing another party's order line, or a cancelled order's, is a problem (Tally offers only the party's open
  orders). Over-billing, another rate, unit or item, and a closed line only warn.
- **R10 — the first own entry next to an ERP source:** the first own sales invoice (or purchase bill) in a book where a matching
  integration source is on needs `confirm_double_booking` from an admin; later ones carry a warning.
- **R11 — quantities the IRP needs:** a goods line of an invoice needs a quantity; a value-only note line and a service line send `Qty 0`
  with the value as one unit's price. Tally e-invoices value-only credit notes this way.

## Review Focus

1. **A draft saved, then its order line closed short or its order cancelled, then saved again:** the second save warns `order_closed`
   (closed) or refuses (cancelled), judged on the order as it is then — Task 9.
2. **A note against a Tally-era invoice** (no line rows) **with a quantity line:** warns `note_qty_no_line` and posts; nothing throws —
   Task 10.
3. **Cancel and re-enter of an invoice that billed an order:** the order's pending goes back up as soon as the reversal posts, and the
   replacement's quantity shows as on drafts — Task 15.
4. **An ERP item renamed or switched off after a draft was saved:** the posted record keeps its stamp; a draft saved again takes the new
   name and warns `item_inactive` — Task 7.
5. **A dispatch update after the IRN was cancelled** (no active IRN) changes the address; an active e-way bill in any mode still blocks it —
   Task 15.

---

## The files

| File | Responsibility | Task |
|---|---|---|
| `supabase/migrations/20261123120000_ga_trade.sql` | nine tables, four columns, three guards | 1 |
| `server/src/ga-pg-trade-fixtures.js` | one boot with invented ERP items, ledgers, rules (not a `*.test.js`) | 1 |
| `client/src/lib/general-accounting/trade.js` | PURE: item kinds, tax fill, ledger rule pick, goods rate, order figures, details with updates | 2 |
| `server/src/ga-trade-masters.js` | item defaults, overrides, ledger rules, "GST follows the goods", party addresses, the item lookup | 3–5 |
| `server/src/routes/ga-trade.js` | the slice's router (masters, items, sales orders) | 3–5, 8 |
| `server/src/ga-trade-rows.js` | the facts a form's build needs; THE row writer; rows read back; dispatch updates | 7, 9, 10, 15 |
| `server/src/ga-sales-orders.js` | orders: create, amend, close short, reopen, cancel; pending; the posting's lock | 8, 9 |
| `server/src/ga-trade-reports.js` | pending orders, item-wise registers, waiting lines | 17 |
| `client/src/components/general-accounting/trade/*.jsx` | pickers, panels, dialogs, order screens, master screens | 19–22 |
| `client/src/lib/general-accounting/invoice-print.js` | PURE: the print's model | 22 |

Modified: `ga-arap-build.js`, `ga-arap.js`, `routes/ga-arap.js`, `ga-vouchers.js`, `ga-post-hooks.js`, `ga-numbering.js`,
`routes/ga-core.js`, `ga-migration.js`, `tally-xml.js`, `ga-gst-docs.js`, `ga-compliance-gst.js`, `compliance.js`, `ga-integrations.js`,
`ga-search.js`, `routes/ga-reports-ext.js`, `ga-reports-ext-export.js`, `db.js`, `app.js`, `tables.js`, `writeOnce.js`, `keys.js`, `nav.js`,
`shell/model.js`, `arap.js`, `EntryForm.jsx`, `LedgerForm.jsx`, `Prints.jsx`, `NumberingSeries.jsx`, and the pins named in each task.

### Routes added

| Route | Cap | Task |
|---|---|---|
| `GET /general-accounting/trade/settings?book=` | view | 3 |
| `PUT /general-accounting/trade/item-defaults` · `PUT …/trade/item-overrides` | ledger | 3 |
| `POST /general-accounting/trade/ledger-rules` · `PUT …/trade/ledger-rules/:id` · `PUT …/trade/follows-goods` | ledger | 3 |
| `GET /general-accounting/trade/addresses?book=&ledger=` (view) · `POST …/trade/addresses` · `PUT …/trade/addresses/:id` (ledger) | | 4 |
| `GET /general-accounting/trade/items?book=&party=&side=&scope=&q=` | view | 5 |
| `GET /general-accounting/sales-orders?book=&party=&status=` · `GET …/sales-orders/pending-lines?book=&party=` · `GET …/sales-orders/:id` | view | 8 |
| `POST /general-accounting/sales-orders` · `PUT …/:id` · `POST …/:id/close` · `POST …/:id/reopen` · `POST …/:id/cancel` | enter | 8 |
| `GET /general-accounting/numbering-switch?book=` (view) · `PUT /general-accounting/numbering-switch` (admin) | | 11 |
| `POST /general-accounting/arap/entries/:id/dispatch-update` · `POST …/arap/entries/:id/reenter` | enter | 15 |
| `GET /general-accounting/reports/pending-orders` · `…/reports/item-register` · `…/reports/waiting-items` | view | 17 |

`pending-lines` is declared before `/:id` in the router. `…/reenter` can post the reversal, so it goes into `MINTING_POSTS`.

---

## Phase A — Foundation

### Task 1: The trade migration, its replay, the table lists and the test boot

**Files:**
- Create: `supabase/migrations/20261123120000_ga_trade.sql`
- Modify: `server/src/db.js` (one replay line after `20261121130000_ga_hsn_directory.sql`, with a comment naming this design)
- Modify: `client/src/lib/general-accounting/tables.js` (`GA_SLICE_TABLES` gains the nine, in the migration's order, under a comment
  naming the file)
- Modify pins: `server/src/ga-wiring.test.js` (replayed 12 → 13, created 42 → 51, `13 + 29 + 51`), `server/src/ga-migration-pins.test.js`
  (the steps list), `server/src/ga-foundation.test.js` (its migrations list), `server/src/ga-pg-schema.test.js` (84 → 93 and its comment)
- Create: `server/src/ga-pg-trade-fixtures.js`, `server/src/ga-trade-migration.test.js`, `server/src/ga-pg-trade-schema.test.js`

**Interfaces:**
- Produces the tables and columns below, and `gaTradeBoot(label, { settings = false } = {})` in `ga-pg-trade-fixtures.js` →
  `{ h, CI, DP, L, ERP, ok, call, entry, submit, post, rowsOf, detailsOf }`:
  - `L`: CI ledger ids `pharma`, `bluepeak` (customers), `walkin` (customer, no ERP link), `greyleaf` (vendor), `salesInter`, `salesLocal`,
    `salesReturns`, `purchases`, `purchaseReturns`, `freight`, `roundOff`, and the six GST tax-role ledgers.
  - `ERP`: ids `pharma`, `bluepeak` (customers), `greyleaf` (vendor), `board`, `ink` (materials), `carton1`, `carton2` (pharma's products),
    `label1` (bluepeak's), `oldCarton` (pharma's, `active = 0`), `die` (tool).
  - `ok(method, url, body, who = 'acct')`; `entry(kind, form, who, key)` → POST `/arap/entries` answer; `submit(id, who)` → posted voucher;
    `post(kind, form, who)` → posted voucher; `rowsOf(voucherId)` → `ga_arap_lines` rows by `line_no`; `detailsOf(voucherId)` → the row;
    `saleForm(over)` → a CI sales invoice form to `pharma` dated `2027-01-15` with one ledger line (`salesInter`, HSN `48192090`, 1,000 ×
    `2.45`), for tests that need any posted invoice.
  - `{ settings: true }` also inserts (SQL) the defaults `product:carton` → `48192090`/`NOS`/`NOS`, `product:label` → `48211020`/`NOS`/`NOS`,
    `material:ink` → `32151990`/`KG`/`KGS`; the rules sales·inter → `salesInter`, sales·intra → `salesLocal`, sales_return → `salesReturns`,
    purchase → `purchases`, purchase_return → `purchaseReturns` (supply and rate any); and `gst_follows_goods` on `freight`.

**The tables** (columns in order; who/when is `created_by_id, created_by, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_by_id,
updated_by, updated_at` unless said):

| Table | Columns and keys |
|---|---|
| `ga_party_addresses` | `id`, `book_id`, `ledger_id` (FK `(ledger_id, book_id)` → `ga_ledgers`), `label` (1–60), `print_name` (≤200), `line1`, `line2` (≤100), `place` (≤50), `pin` (`^[1-9][0-9]{5}$`), `state_code` (`^[0-9]{2}$`), `gstin` (`^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$`), `phone` (≤20), `email` (≤200), `default_billing`, `default_shipping` (BOOLEAN NOT NULL DEFAULT false), `active` (DEFAULT true), `source` (`'ui'`,`'erp'`,`'tally'`, DEFAULT `'ui'`), who/when. Partial unique indexes `ga_party_addresses_one_billing` ON `(ledger_id) WHERE default_billing AND active`, `ga_party_addresses_one_shipping` likewise. |
| `ga_item_defaults` | `id`, `book_id`, `item_source` (`'product'`,`'material'`,`'tool'`), `item_kind` (TEXT NOT NULL DEFAULT `''`, ≤40), `hsn_sac` (`^[0-9]{2,8}$`), `unit` (≤20), `uqc` (`^[A-Z]{3}$`), who/when, UNIQUE `(book_id, item_source, item_kind)`. |
| `ga_item_overrides` | `id`, `book_id`, `item_source`, `item_id` INTEGER NOT NULL (the ERP id, bare), `hsn_sac`, `unit`, `uqc`, who/when, UNIQUE `(book_id, item_source, item_id)`. |
| `ga_item_ledger_rules` | `id`, `book_id`, `purpose` (`'sales'`,`'sales_return'`,`'purchase'`,`'purchase_return'`), `supply` (`'intra'`,`'inter'`, NULL = either), `gst_rate` NUMERIC(7,4) (≥0, not NaN; NULL = any), `ledger_id` (FK `(ledger_id, book_id)`), `active` (DEFAULT true), `notes`, who/when. Unique index `ga_item_ledger_rules_one` ON `(book_id, purpose, COALESCE(supply, ''), COALESCE(gst_rate, -1)) WHERE active`. |
| `ga_sales_orders` | `id`, `book_id`, `party_ledger_id` (FK `(party_ledger_id, book_id)`), `order_no` (btrim ≠ '', ≤60), `order_date`, `our_ref` (≤100), `due_date`, `payment_terms` (≤200), `narration` (≤2000), `status` (`'open'`,`'closed'`,`'cancelled'`, DEFAULT `'open'`), `status_reason`, `status_by_id`, `status_by`, `status_at`, who/when. UNIQUE `(id, book_id)`; index `(book_id, party_ledger_id, lower(order_no))`. |
| `ga_sales_order_lines` | `id`, `book_id`, `order_id` (FK `(order_id, book_id)` → `ga_sales_orders (id, book_id)`), `line_no` (≥1), `item_source`, `item_id`, `item_code`, `item_name` (NOT NULL), `party_item_code`, `description` (≤500), `qty` NUMERIC(18,3) (>0), `unit`, `uqc`, `rate` NUMERIC(18,4) (≥0), `amount` NUMERIC(18,2), `hsn_sac`, `gst_rate` NUMERIC(7,4) (shown only), `due_date`, `closed_qty` NUMERIC(18,3) NOT NULL DEFAULT 0 (≥0), `closed_reason`, `closed_by_id`, `closed_by`, `closed_at`, who/when. UNIQUE `(order_id, line_no)`, UNIQUE `(id, book_id)`. |
| `ga_arap_lines` | `id`, `book_id`, `form_id` (FK → `ga_arap_forms(id)`), `voucher_id` (FK `(voucher_id, book_id)` → `ga_vouchers`), `line_no` (the form's, ≥1), `voucher_line_no` (≥1), `kind` (`'item'`,`'ledger'`), `ledger_id` (FK `(ledger_id, book_id)`), `item_source`, `item_id`, `item_code`, `item_name`, `party_item_code`, `erp_missing` (BOOLEAN NOT NULL DEFAULT false), `description`, `hsn_sac`, `qty` NUMERIC(18,3), `unit`, `uqc`, `rate` NUMERIC(18,4), `taxable` NUMERIC(18,2) NOT NULL, `gst_rate` NUMERIC(7,4) NOT NULL DEFAULT 0, `tax_type`, `packages` (≤50), `order_line_id` (FK `(order_line_id, book_id)` → `ga_sales_order_lines (id, book_id)`), `against_line_id` (FK `(against_line_id, book_id)` → `ga_arap_lines (id, book_id)`), `itc`, `created_at`. CHECKs: `(kind = 'item') = (item_source IS NOT NULL AND item_id IS NOT NULL)`; `NOT erp_missing OR kind = 'ledger'`. UNIQUE `(voucher_id, line_no)`, UNIQUE `(id, book_id)`; indexes on `order_line_id`, `against_line_id`, `(book_id, item_source, item_id)`. |
| `ga_arap_details` | `id`, `book_id`, `form_id` (UNIQUE, FK → `ga_arap_forms(id)`), `voucher_id` (UNIQUE; FK `(voucher_id, book_id)`), `bill_to`, `ship_to`, `supplier_address`, `dispatch_from` (JSONB, each `jsonb_typeof = 'object'` when not null), `buyer_order_no` (≤60), `buyer_order_date`, `other_references` (≤200), `payment_terms` (≤200), `dispatch_doc_no` (≤60), `dispatched_through` (≤100), `transporter_id` (≤15), `transport_mode` (`'road'`,`'rail'`,`'air'`,`'ship'`), `vehicle_no` (≤20), `vehicle_type` (`'regular'`,`'odc'`), `lr_no` (≤30), `lr_date`, `distance_km` INTEGER (0–4000), `destination` (≤100), `delivery_terms` (≤200), `created_at`. |
| `ga_arap_detail_updates` | `id`, `book_id`, `voucher_id` (FK `(voucher_id, book_id)`), `changes` JSONB NOT NULL (object), `before` JSONB NOT NULL (object), `reason` (btrim ≠ ''), `source` (`'ui'`,`'ewb'`, DEFAULT `'ui'`), `created_by_id`, `created_by`, `created_at`. Index `(voucher_id, id)`. |

A line's GST row is found by `(voucher_id, voucher_line_no, tax_kind = 'gst')`: the build writes one per line, and a draft's tax rows are
rewritten on every save, so no tax-row id is kept.

**Columns added:** `ga_ledgers.gst_follows_goods BOOLEAN NOT NULL DEFAULT false`; `ga_arap_settings.bank_details_printed TEXT`
(≤1000); `ga_arap_settings.own_invoicing_from TEXT` (`^[0-9]{4}-[0-9]{2}-01$`); `ga_vouchers.issued_number TEXT` (btrim ≠ '', ≤50).

**Guards:** `ga_arap_rows_guard()` on `ga_arap_lines` and `ga_arap_details`, before insert/update/delete, written as
`ga_arap_form_guard()` (the voucher read `FOR SHARE`; posted → raise with `detail = 'GA_POSTED_IMMUTABLE'`, message
`Voucher %s is posted. Its lines and details cannot be changed.`). `ga_arap_detail_updates` refuses UPDATE and DELETE with
`detail = 'GA_AUDIT_APPEND_ONLY'` (message `A dispatch update is kept as it was made: it is never changed or removed.`). `ga_no_truncate`
on all nine.

- [ ] **Step 1: Write the failing tests**

```js
// ga-trade-migration.test.js — the file's shape (as ga-foundation.test.js pins the extensions migration's)
test('the trade migration: house header, short lock, idempotent DDL, no data, never applied remotely', () => {
  assert.match(sql, /set local lock_timeout = '1s';/); assert.match(sql, /Mirrored locally by server\/src\/db\.js init\(\)/);
  assert.match(sql, /NOT applied to any remote database/); assert.doesNotMatch(sql, /\b(INSERT INTO|UPDATE \w+ SET|DELETE FROM)\b/i);
  assert.doesNotMatch(sql, /CREATE TABLE (?!IF NOT EXISTS)/i); assert.doesNotMatch(sql, /ADD COLUMN (?!IF NOT EXISTS)/i);
});
test('nine tables, the four columns, the row guard on lines and details, append-only updates', () => {
  assert.deepEqual(tablesOf(sql), ['ga_party_addresses', 'ga_item_defaults', 'ga_item_overrides', 'ga_item_ledger_rules', 'ga_sales_orders',
    'ga_sales_order_lines', 'ga_arap_lines', 'ga_arap_details', 'ga_arap_detail_updates']);
  for (const c of ['ga_ledgers ADD COLUMN IF NOT EXISTS gst_follows_goods', 'ga_arap_settings ADD COLUMN IF NOT EXISTS bank_details_printed',
    'ga_arap_settings ADD COLUMN IF NOT EXISTS own_invoicing_from', 'ga_vouchers ADD COLUMN IF NOT EXISTS issued_number']) assert.ok(sql.includes(c), c);
  assert.match(sql, /trigger ga_arap_rows_guard before insert or update or delete on ga_arap_lines/i);
  assert.match(sql, /trigger ga_arap_rows_guard before insert or update or delete on ga_arap_details/i);
});
// ga-pg-trade-schema.test.js (gaTradeBoot('trade-schema'))
test('a posted invoice\'s rows are frozen; updates are append-only; no truncate', gate, async () => {
  const v = await post('sales_invoice', saleForm());                       // a ledger-line invoice: no item settings needed
  await assert.rejects(h.db.q(`INSERT INTO ga_arap_lines (book_id, form_id, voucher_id, line_no, voucher_line_no, kind, ledger_id, taxable)
    SELECT book_id, id, voucher_id, 99, 1, 'ledger', party_ledger_id, 1 FROM ga_arap_forms WHERE voucher_id = $1`, [v.id]), /cannot be changed/);
  const u = await h.db.one(`INSERT INTO ga_arap_detail_updates (book_id, voucher_id, changes, before, reason) VALUES ($1,$2,'{}','{}','t') RETURNING id`, [CI, v.id]);
  await assert.rejects(h.db.q('UPDATE ga_arap_detail_updates SET reason = $2 WHERE id = $1', [u.id, 'x']), /never changed or removed/);
  for (const t of NINE) await assert.rejects(h.db.q(`TRUNCATE ${t}`), /GA_NO_TRUNCATE|truncate/i);
});
```

- [ ] **Step 2: Run them, and the pins.** `node --test src/ga-trade-migration.test.js src/ga-wiring.test.js src/ga-migration-pins.test.js src/ga-foundation.test.js`
  — Expected: FAIL (no migration; the pins still count 42 and 12).
- [ ] **Step 3: Write the migration, the replay line, the list entries and the pin numbers;** then `ga-pg-trade-fixtures.js`, modelled on
  `ga-pg-arap.test.js`'s `before()` (its ledger helper and its GST-rule inserts). CI is in state 03. The rules it inserts (invented test
  values): HSN prefix `4819` 5%, `4821` 18%, `9967` 18%, `4810` 18%, `3215` 18%. ERP rows go in by SQL with "(Demo)" names; a GSTIN is
  made with `gaGstinCheckChar` as `ga-pg-arap.test.js` does.
- [ ] **Step 4: Run** the four pure files above, then `ga-pg-trade-schema.test.js` and `ga-pg-schema.test.js`. Expected: PASS.

### Task 2: The shared pure rules — `client/src/lib/general-accounting/trade.js`

**Files:** Create `client/src/lib/general-accounting/trade.js`; Test `server/src/ga-trade.test.js`.

**Interfaces (Produces, all PURE, imported by server and screens):**
- `GA_ITEM_SOURCES = ['product', 'material', 'tool']`; `GA_TRADE_PURPOSES = ['sales', 'sales_return', 'purchase', 'purchase_return']`.
- `gaItemKindKey(item) -> string`: a product's `product_type ?? ''`, a material's `category`, a tool's `family`.
- `gaItemTaxFill({ item, override = null, defaults = [], hsnUqc = new Map() }) -> { hsn_sac, unit, uqc, from: { hsn_sac, unit, uqc } }` —
  each field from the first that has it: the override; the ERP item's own (`item.erp_hsn`, `item.erp_unit`, materials only); the kind
  default (`defaults` row with `item_source === item.source && item_kind === gaItemKindKey(item)`); for the UQC only, `hsnUqc` (code → uqc)
  by the exact code, else the longest code in the map that the HSN starts with. `from` names `'override' | 'erp' | 'kind' | 'hsn' | null`.
- `gaPurposeOfKind(kind) -> purpose`: `sales_invoice`, `debit_note` → `'sales'`; `credit_note` → `'sales_return'`; `purchase_bill` →
  `'purchase'`; `vendor_debit_note` → `'purchase_return'`.
- `gaLedgerRuleFor(rules, { purpose, supply, rate_e4 }) -> rule | null` — active rules of the purpose whose `supply` is null or equal and
  whose `gst_rate_e4` is null or equal; the most particular wins, supply before rate (score supply 2 + rate 1).
- `gaGoodsRate(lines) -> { rate_e4, mixed } | null` — over `[{ kind, tax_type, taxable_paise, gst_rate_e4 }]`, the item lines that are
  `'taxable'`: one rate → `mixed: false`; several → the rate of the largest taxable value (the first on a tie), `mixed: true`; none → null.
- `gaOrderLineFigures({ ordered_e3, billed_e3, drafts_e3, closed_e3 }) -> { open_e3, pending_e3, over_e3, drafts_e3 }` — open = ordered −
  closed; pending = max(0, open − billed); over = max(0, billed − open).
- `gaOrderStatusOf(order, lines) -> 'open' | 'billed' | 'closed' | 'cancelled'` — `order.status` cancelled or closed wins; else billed
  when every line's `pending_e3` is 0; else open.
- `GA_TRANSPORT_FIELDS = ['dispatched_through', 'transporter_id', 'vehicle_no', 'vehicle_type', 'lr_no', 'lr_date', 'destination',
  'distance_km']` (§8.12, changeable at any time); `GA_ADDRESS_UPDATE_FIELDS = ['line1', 'line2', 'place', 'pin']` (bill_to, ship_to).
- `gaDetailsEffective(details, updates) -> details` — the updates in id order: transport fields replace, `bill_to`/`ship_to` merge field-wise.
- `gaSameAddress(a, b) -> boolean` — line1, line2, place, pin, state_code and gstin equal, ignoring case and runs of spaces.
- `GA_OWN_KINDS_OF_SOURCE = { 'sales.invoice': ['sales_invoice'], 'purchase.bill': ['purchase_bill'], 'stock.grn': ['purchase_bill'] }`.

- [ ] **Step 1: Write the failing tests** — one `test()` per export, with these cases among them:

```js
test('tax fill: override, then the ERP item, then the kind; UQC last from the HSN list', () => {
  const ink = { source: 'material', id: 2, category: 'ink', erp_hsn: null, erp_unit: 'kg' };
  const f = T.gaItemTaxFill({ item: ink, defaults: [{ item_source: 'material', item_kind: 'ink', hsn_sac: '32151990', unit: 'KG', uqc: null }],
    hsnUqc: new Map([['3215', 'KGS']]) });
  assert.deepEqual(f, { hsn_sac: '32151990', unit: 'kg', uqc: 'KGS', from: { hsn_sac: 'kind', unit: 'erp', uqc: 'hsn' } });
  assert.equal(T.gaItemTaxFill({ item: ink, override: { hsn_sac: '32159090' } }).hsn_sac, '32159090');
});
test('ledger rule: supply beats rate, both beat neither', () => {
  const rules = [r(1, 'sales', null, null), r(2, 'sales', null, 50000), r(3, 'sales', 'inter', null)];
  assert.equal(T.gaLedgerRuleFor(rules, { purpose: 'sales', supply: 'inter', rate_e4: 50000 }).id, 3);
  assert.equal(T.gaLedgerRuleFor(rules, { purpose: 'sales', supply: 'intra', rate_e4: 50000 }).id, 2);
  assert.equal(T.gaLedgerRuleFor(rules, { purpose: 'purchase', supply: 'intra', rate_e4: 0 }), null);
});
test('goods rate: one rate; mixed takes the largest line\'s; no goods is null', () => { /* 5% and 18% lines, 18% the larger → { 180000, true } */ });
test('order figures never go below zero and say the over-billing', () => {
  assert.deepEqual(T.gaOrderLineFigures({ ordered_e3: 10000000, billed_e3: 11000000, drafts_e3: 0, closed_e3: 0 }),
    { open_e3: 10000000, pending_e3: 0, over_e3: 1000000, drafts_e3: 0 });
});
test('details with updates: transport replaces, an address merges, in id order', () => { /* two updates of vehicle_no: the later wins */ });
```

- [ ] **Step 2: Run** `node --test src/ga-trade.test.js` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement the exports** in `trade.js`, importing nothing but `./money.js` if needed (it must load in the browser and in node).
- [ ] **Step 4: Run** `node --test src/ga-trade.test.js src/ga-wiring.test.js` — Expected: PASS.

## Phase B — Masters

### Task 3: Item defaults, overrides, ledger rules and the "GST follows the goods" mark

**Files:**
- Create: `server/src/ga-trade-masters.js`, `server/src/routes/ga-trade.js`
- Modify: `server/src/app.js` (`import gaTrade from './routes/ga-trade.js';` and `app.use('/api', gaTrade);` right after `gaHsn`)
- Modify: `server/src/ga-foundation.test.js` (`ROUTERS` + `'ga-trade'`, `ROUTER_NAMES` + `'gaTrade'`)
- Modify: `server/src/ga-arap-build.js` (export `gaItemLedgerProblem(ledger, where)`, today's private `itemLedgerProblem`)
- Modify: `server/src/ga-errors.js` (map the unique index `ga_item_ledger_rules_one` to `GA_EXISTS` with field `purpose`)
- Test: `server/src/ga-pg-trade-masters.test.js` (`gaTradeBoot('trade-masters')`, no settings)

**Interfaces (Produces):**
- `gaTradeSettings(rd, bookId) -> { defaults, overrides, rules, follows_goods: number[], kinds: { product: string[], material: string[],
  tool: string[] } }` — `rules[i].gst_rate_e4` is ten-thousandths or null; `kinds.product` is the ERP's distinct `products.product_type`
  plus `''`, `material` the category list, `tool` the family list.
- `gaSaveItemDefault(qc, oc, input, actor)` — `{ book_id, item_source, item_kind, hsn_sac, unit, uqc }`; all three null deletes the row.
  Audit entity `'item_default'`, action `'save'` or `'remove'`.
- `gaSaveItemOverride(qc, oc, input, actor)` — `{ book_id, item_source, item_id, … }`; the ERP row must exist, else 400 `GA_BAD_INPUT`
  field `item_id`. Audit `'item_override'`.
- `gaCreateLedgerRule(qc, oc, input, actor)`, `gaUpdateLedgerRule(qc, oc, id, input, actor)` — the ledger passes `gaItemLedgerProblem`;
  a second active rule of the same purpose, supply and rate → 409 `GA_EXISTS` (checked first; the index is the backstop). Audit
  `'item_ledger_rule'` `'create'`/`'edit'`.
- `gaSetFollowsGoods(qc, oc, { book_id, ledger_id, on }, actor)` — refuses a party's or a bank/cash ledger. Audit entity `'ledger'`,
  action `'follows_goods'`, before/after the flag.
- Cleaning: HSN 2–8 digits (spaces and dots dropped), UQC three capitals, unit ≤20, kind ≤40, rate through `gaRateE4` (blank = any),
  supply `'intra' | 'inter' | null`.

- [ ] **Step 1: Write the failing pg tests** — `the settings answer is empty, then shows what was saved` · `a default saved with nothing
  in it is removed` · `an override for an item the ERP lacks is refused (400, field item_id)` · `two active rules alike: the second is 409
  GA_EXISTS` · `a rule to a party's ledger is refused` · `a viewer reads but cannot save (403)` · `the follows-goods mark is set and audited`
  · `a ledger of book DP named in a CI rule is refused`.
- [ ] **Step 2: Run** the pg file — Expected: FAIL (404s: no router).
- [ ] **Step 3: Implement** the five functions and the six routes of the table above in `routes/ga-trade.js`, with the router's header
  comment listing them as `routes/ga-arap.js` does.
- [ ] **Step 4: Run** the pg file and `node --test src/ga-foundation.test.js src/ga-wiring.test.js` — Expected: PASS.

### Task 4: Party addresses

**Files:** Modify `server/src/ga-trade-masters.js`, `server/src/routes/ga-trade.js`, `server/src/ga-arap-build.js` (the address
cleaner, pure, so the bill form reuses it in Task 6); Test `server/src/ga-pg-trade-masters.test.js`, `server/src/ga-trade-build.test.js`.

**Interfaces (Produces):**
- `gaCleanAddress(raw, field) -> { address_id, name, line1, line2, place, pin, state_code, gstin } | null` in `ga-arap-build.js`: null or
  an object; `address_id` an id or null; `name` ≤200; `line1`, `line2` ≤100; `place` ≤50; `pin` `^[1-9][0-9]{5}$`; `state_code` two
  digits; `gstin` the GSTIN shape (`gaIsGstin`, kept as `gaTaxId`); a wrong kind of value → 400 `GA_BAD_INPUT` at `<field>.<key>`.
  A party address's `print_name` is `name` here.
- `gaPartyAddresses(rd, bookId, ledgerId) -> { addresses, erp_suggestion }` — active first, then label. `erp_suggestion` (unsaved) only when
  the ledger has no address and links to an ERP customer (city, state name → code with `gaMigStateCode`, GSTIN) or vendor (address, city,
  `state_code`, GSTIN): `{ label: 'From the ERP', print_name, line1, place, state_code, gstin, default_billing: true, default_shipping: true }`.
  A read never writes.
- `gaCreatePartyAddress(qc, oc, input, actor)`, `gaUpdatePartyAddress(qc, oc, id, input, actor)` — the ledger is a party's of this book
  (`gaArapPartySides`); a blank GSTIN on create takes the ledger's; a blank state takes the GSTIN's (`gaStateOfGstin`); a GSTIN whose state
  differs from `state_code` → 400 `GA_BAD_INPUT` field `gstin`. Marking a default clears that mark on the ledger's other addresses in the
  same transaction (their rows locked `FOR UPDATE` first). Audit `'party_address'` `'create'`/`'edit'`.

- [ ] **Step 1: Write the failing tests** — pure: `an address is cleaned to one spelling; a five-digit PIN and a bad GSTIN are refused at
  their field`. Pg: `two addresses; marking the second the billing default clears the first` · `an address
  registered in another state keeps its own GSTIN and state` · `a GSTIN that disagrees with its state is refused` · `a party with none,
  linked to an ERP vendor, gets the vendor's address as a suggestion, and nothing is written` · `a viewer cannot add one` · `an address on
  another book's ledger is refused`.
- [ ] **Step 2: Run** — Expected: FAIL. **Step 3: Implement** the three functions and three routes. **Step 4: Run** — Expected: PASS.

### Task 5: The item lookup the pickers read

**Files:** Modify `server/src/ga-trade-masters.js`, `server/src/routes/ga-trade.js`; Test `server/src/ga-pg-trade-masters.test.js`
(a second `describe` booting `{ settings: true }` is not possible in one process: insert the defaults this test needs by SQL in its own
`test()`).

**Interfaces (Produces):** `gaTradeItems(rd, bookId, { partyLedgerId = null, side, scope = 'party', q = '', limit = 50 }) ->
{ items, scope, no_customer }`:
- sales, scope `'party'`: the products of the ERP customer the party ledger links to, active first, then name; a party with no customer
  link → `{ items: [], no_customer: true }`.
- sales, scope `'all'`: products (the party's first), then materials, then tools. Purchases: materials, then tools, then products.
- `q` matches code, name and party item code, ignoring case. At most `limit` (≤200).
- Each item: `{ source, id, code, name, party_item_code, kind, customer_id, active, mine, fill }`, `fill` from `gaItemTaxFill` with the
  book's override, defaults and `ga_hsn_codes` UQCs. Tools' name is `title`; ERP `active` is INTEGER (1/0) → boolean.

- [ ] **Step 1: Write the failing pg tests** — `the pharma party sees its two cartons, active first, filled from the carton default` ·
  `scope all lists the other customer's label after its own` · `a purchase opens on materials` · `the party item code finds DP-110` · `a
  party with no customer link says so` · `an override beats the kind default; a material's own HSN beats its kind's`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** `gaTradeItems` and `GET /general-accounting/trade/items`. **Step 4: Run** — PASS.

## Phase C — The documents layer

### Task 6: The bill form's new fields and the build (pure)

**Files:**
- Modify: `server/src/ga-arap-build.js` (`cleanItem`, `gaArapCleanForm`, `gaArapBuildItems`, `gaArapShownBuild`; new `gaArapStampItems`)
- Modify: `client/src/lib/general-accounting/arap.js` (`gaArapEmptyItem`, `gaArapItemsForm`, `gaArapStateFromForm` carry the new fields)
- Test: `server/src/ga-trade-build.test.js` (a `ctxOf(over)` fixture: book state 03, the ledgers map, rules, and the trade facts below)

**Interfaces:**
- Consumes: Task 2's `gaItemTaxFill`, `gaLedgerRuleFor`, `gaPurposeOfKind`, `gaGoodsRate`; Task 4's `gaCleanAddress`.
- Produces — **the form** (cleaned; a 400 for a value of the wrong kind):
  - per line: `item` (null or `{ source, id, code, name, party_code }`, source in `GA_ITEM_SOURCES`), `uqc` (three capitals), `packages`
    (≤50), `erp_missing` (bool; with `item` → 400), `order_line_id` (sales invoices only, else 400), `against_line_id` (notes only:
    `credit_note`, `debit_note`, `vendor_debit_note`; else 400).
  - header, item kinds: `bill_to`, `ship_to` (receivable kinds), `supplier_address` (payable kinds), `dispatch_from` (`sales_invoice`,
    `debit_note`; blank means the book's own address), each through `gaCleanAddress` (Task 4); and `details`, an object whose keys are
    exactly `ga_arap_details`' columns, each optional: `buyer_order_no` ≤60, `buyer_order_date`, `other_references` ≤200, `payment_terms`
    ≤200, `dispatch_doc_no` ≤60, `dispatched_through` ≤100, `transporter_id` ≤15, `transport_mode` road|rail|air|ship, `vehicle_no` ≤20
    (capitals, no spaces), `vehicle_type` regular|odc, `lr_no` ≤30, `lr_date`, `distance_km` 0–4000, `destination` ≤100, `delivery_terms`
    ≤200. Export `gaCleanDetails(raw, field)` (Task 15 cleans a dispatch update with it).
- Produces — **the context the build reads** (Task 7 fills it): `ctx.items` (Map `'source:id'` → `{ source, id, code, name,
  party_item_code, kind, customer_id, active, erp_hsn, erp_unit }`), `ctx.trade` `{ defaults, overrides (Map 'source:id'), hsnUqc,
  rules }`, `ctx.orderLines` (Map id → order line facts, Task 9), `ctx.againstLines` (Map id → line facts, Task 10), `ctx.switchFrom`,
  and on each ledger `gst_follows_goods`.
- Produces — **`gaArapStampItems(form, ctx) -> form`** (pure): every item line takes `code`, `name`, `party_code` from `ctx.items`, and a
  blank `hsn_sac`, `unit` or `uqc` from `gaItemTaxFill`. Called before the build and before the form is stored.
- Produces — **the build**: `out.items[i]` gains `voucher_line_no` (the voucher line it posts as), `kind` (`'item'|'ledger'`), `item`,
  `uqc`, `packages`, `erp_missing`, `order_line_id`, `against_line_id`, `gst_rate_e4`; `gaArapShownBuild` adds `ledger_name` to each item.

**Build changes (`gaArapBuildItems`):**
1. **Party tax identity.** Sales: the party GSTIN on the tax rows and the B2B/B2C call is the bill-to's GSTIN when valid, else the ledger's;
   place of supply = `f.place_of_supply || f.bill_to?.state_code || against?.place_of_supply || partyState`. Purchases: supplier state =
   `f.supplier_state || f.supplier_address?.state_code || partyState`; the GSTIN is the supplier address's when valid, else the ledger's.
   `no_gstin` warns on that GSTIN.
2. **Item lines.** An item missing from `ctx.items` → problem at `lines[i].item`, `Line n: that item isn't one of the ERP's.` Warnings,
   each with `{ line: i + 1 }`: `item_inactive`; `item_other_customer` (a product whose `customer_id` is not the party's ERP customer);
   `item_default_changed` (a non-blank HSN, unit or UQC that differs from the fill, naming which); `no_uqc` (a goods line — HSN not starting
   `99` — with no UQC: `an e-invoice needs a UQC`).
3. **Ledger by the rules.** An item line with no `ledger_id` takes `gaLedgerRuleFor(ctx.trade.rules, { purpose: gaPurposeOfKind(kind),
   supply: intra ? 'intra' : 'inter', rate_e4 })`; no rule → today's problem `choose the … ledger`. The rate is worked out first for such
   lines. The ledger used goes on the voucher line and into `out.items[i].ledger_id`.
4. **GST follows the goods.** Rates are worked in two passes: goods (item lines) first, then the rest. A taxable ledger line whose ledger has
   `gst_follows_goods` takes `gaGoodsRate(goods lines)` with no confirmation; `mixed` warns `charge_mixed_rates` (`… the CA should confirm the
   rate for an invoice of mixed rates.`); a typed rate that differs warns `charge_rate_follows_goods`; no goods → its own rule, as today.
   Lines keep their order in the output.
5. **Before the switch.** For `sales_invoice`, `credit_note`, `debit_note`, `vendor_debit_note` dated before `ctx.switchFrom`: warning
   `before_switch`: `This month's documents were issued from Tally, and its GSTR-1 may already be filed.`

- [ ] **Step 1: Write the failing tests** — cleaning: `an item line with erp_missing is refused`, `an order line on a credit note is
  refused`, `an against line on an invoice is refused`, `a PIN of five digits is refused`; stamping: `the ERP's name and code replace
  what was sent; a blank HSN, unit and UQC fill from the carton default`; build:

```js
test('an item line with no ledger posts to the interstate sales rule\'s ledger', () => {
  const b = gaArapBuild('sales_invoice', form({ party: PHARMA_02, lines: [carton(10000, '2.45')] }), ctxOf());
  assert.equal(b.problems.length, 0); assert.equal(b.items[0].ledger_id, L.salesInter); assert.equal(b.items[0].voucher_line_no, 2);
});
test('freight that follows the goods takes 5% with no confirmation; with an 18% line larger, 18% and a warning', () => {});
test('the bill-to\'s GSTIN of another state is the tax rows\' party GSTIN, and the place of supply its state', () => {});
test('another customer\'s product, an inactive one, a changed HSN and a goods line with no UQC each warn, and nothing is refused', () => {});
test('an invoice dated before the switch warns before_switch; one on the day does not', () => {});
test('a purchase from a supplier address in 06 is interstate and carries that address\'s GSTIN', () => {});
test('a form with ledger lines only builds exactly as before', () => {
  // characterisation: in Step 1, before any code changes, run today's gaArapBuild on this fixture and paste its lines, taxes and totals here
  assert.deepEqual(pick(gaArapBuild('sales_invoice', LEDGER_ONLY_FORM, ctxOf())), BEFORE_CHANGE);
});
```

- [ ] **Step 2: Run** `node --test src/ga-trade-build.test.js` — Expected: FAIL.
- [ ] **Step 3: Implement** the cleaning, the stamp and the five build changes.
- [ ] **Step 4: Run** `node --test src/ga-trade-build.test.js src/ga-arap.test.js` — Expected: PASS (today's AR/AP tests unchanged).

### Task 7: The facts a save reads, and the one row writer

**Files:**
- Create: `server/src/ga-trade-rows.js`
- Modify: `server/src/ga-arap.js` (`gaArapLedgersOf`, `gaArapContext`, `gaArapPreview`, `gaArapCreateEntry`, `gaArapUpdateEntry`,
  `gaArapEntryView`, `gaArapFormContext`)
- Test: `server/src/ga-pg-trade-docs.test.js` (`gaTradeBoot('trade-docs', { settings: true })`)

**Interfaces:**
- Produces in `ga-trade-rows.js`:
  - `gaTradeFacts(rd, bookId, form) -> { items, trade, orderLines, againstLines, switchFrom }` — the ERP rows of the form's items (products:
    `product_type`, `customer_id`, `party_item_code`; materials: `category`, `hsn_code` as `erp_hsn`, `unit` as `erp_unit`; tools: `family`,
    `title`), the book's defaults, the overrides for those items, the `ga_hsn_codes` UQCs, the active ledger rules,
    `ga_arap_settings.own_invoicing_from`. `orderLines` and `againstLines` are empty Maps until Tasks 9 and 10.
  - `gaArapWriteRows(qc, { bookId, formId, voucherId, kind, form, built })` — **the only writer of `ga_arap_lines` and `ga_arap_details`**:
    deletes the voucher's rows, inserts one line row per `built.items[i]` with `form.lines[i]`, and one details row for an item kind.
  - `gaArapRowsOf(rd, voucherId) -> { lines, details, updates, effective }` (`effective` = `gaDetailsEffective(details, updates)`).
- Modifies in `ga-arap.js`: the ledgers map carries `gst_follows_goods`; `gaArapContext(rd, bookId, { date, partyId, againstId, form })`
  merges `gaTradeFacts` when `form` is given; create and update run **clean → context → `gaArapStampItems` → build → draft → form row
  (`RETURNING id`) → `gaArapWriteRows`**, all in the route's transaction (an idempotent replay with `voucher.existing` writes nothing), and
  the preview runs the same steps up to the build;
  `gaArapEntryView` adds `rows: gaArapRowsOf(…)`; `gaArapFormContext` adds `switch_from` and, with a party, `party.addresses` (active) and
  `party.last_dispatch` (`dispatched_through`, `transporter_id`, `transport_mode`, `destination` from the effective details of the party's
  last posted sales invoice that has them).

- [ ] **Step 1: Write the failing pg tests:**

```js
test('form and rows agree: every row\'s voucher line and GST row say what the row says', gate, async () => {
  const v = await post('sales_invoice', invoice({ lines: [carton1(10000, '2.45'), carton2(500, '3.10'), freight(150000)] }));
  const rows = await rowsOf(v.id);
  assert.equal(rows.length, 3);
  for (const r of rows) {
    const line = await h.db.one('SELECT ledger_id, credit FROM ga_voucher_lines WHERE voucher_id = $1 AND line_no = $2', [v.id, r.voucher_line_no]);
    assert.equal(line.ledger_id, r.ledger_id); assert.equal(line.credit, r.taxable);
    const tax = await h.db.one(`SELECT taxable_value, rate, hsn_sac FROM ga_voucher_taxes WHERE voucher_id = $1 AND line_no = $2 AND tax_kind = 'gst'`, [v.id, r.voucher_line_no]);
    assert.deepEqual([tax.taxable_value, Number(tax.rate), tax.hsn_sac], [r.taxable, Number(r.gst_rate), r.hsn_sac]);
  }
});
```

  and `the details row holds the bill-to, ship-to and dispatch as sent` · `editing the draft rewrites its rows` · `once posted, its rows and
  details refuse insert, update and delete (GA_POSTED_IMMUTABLE)` · `an ERP rename after posting leaves the record's name; a draft saved
  again takes the new name, and a switched-off item warns item_inactive` (Review Focus 4) · `the context gives the party's addresses and the
  transport of its last posted invoice` · `an invoice of ledger lines only saves, posts and has ledger rows`.
- [ ] **Step 2: Run** the pg file — Expected: FAIL.
- [ ] **Step 3: Implement** `ga-trade-rows.js` and the `ga-arap.js` changes.
- [ ] **Step 4: Run** the pg file, `ga-pg-arap.test.js`, and `node --test src/ga-arap.test.js src/ga-trade-build.test.js` — Expected: PASS.

### Task 8: Sales orders

**Files:** Create `server/src/ga-sales-orders.js`; Modify `server/src/routes/ga-trade.js`; Test `server/src/ga-pg-sales-orders.test.js`
(`gaTradeBoot('sales-orders', { settings: true })`).

**Interfaces (Produces):**
- `GA_ORDER_FIGURES_SQL` — per order line: `ordered`, `billed` (rows of posted, unreversed sales invoices naming it), `drafts` (rows of
  draft or submitted ones), `closed`; turned into figures by `gaOrderLineFigures`.
- `gaOrderList(rd, bookId, { partyLedgerId, status })`, `gaOrderView(rd, bookId, id) -> { order, lines (with figures), shown_status }`.
- `gaCreateOrder(qc, oc, input, actor)` — the party is a customer-side party ledger of the book; `order_no` required; 1–200 lines, each an
  ERP item (stamped as Task 6 stamps), qty > 0, rate ≥ 0, HSN/unit/UQC filled from `gaItemTaxFill` when blank, `gst_rate` from the
  active GST rule for the HSN on the order date (`gaArapGstRuleFor`, shown only, never posted), a line's due date from the header's. The same `order_no` for the same party (ignoring case, not cancelled) → 409 `GA_ORDER_DUPLICATE` unless `confirm_duplicate:
  true`, then a warning `order_duplicate`. Audit `'sales_order'` `'create'`.
- `gaUpdateOrder(qc, oc, id, input, actor)` — locks the order row, then its lines `FOR UPDATE ORDER BY id`; only an open order (else 409
  `GA_ORDER_NOT_OPEN`); lines matched by `id`. Removing a line that posted invoices bill closes its remainder short instead (§8.6), reason
  `Removed from the order`, with a warning `order_line_kept`; removing a line only drafts name → 409 `GA_ORDER_LINE_ON_DRAFTS`, naming the
  drafts. A quantity cut below what's billed warns `order_cut_below_billed`. Audit `'edit'` with before and after.
- `gaCloseOrder(qc, oc, id, { line_id = null, reason }, actor)` — a line's `closed_qty` = its ordered − billed; the whole order: `status =
  'closed'` and every line so; drafts naming a closed line warn `drafts_on_closed`. `gaReopenOrder(…)` undoes it. Reasons required. Audit
  `'close'`/`'reopen'`.
- `gaCancelOrder(qc, oc, id, { reason }, actor)` — only with nothing billed (else 409 `GA_ORDER_BILLED`, `close it short instead`);
  drafts naming it warn `drafts_on_cancelled`. Audit `'cancel'`.
- `gaPendingLines(rd, bookId, partyLedgerId)` — the party's open orders' lines with pending > 0, earliest due first (line due, else order
  due, else order date), each with `order_no`, `order_date`, item, `pending_e3`, `drafts_e3`, rate, due date, unit, UQC, HSN, description.

- [ ] **Step 1: Write the failing pg tests** — `a new order is open with everything pending` · `the same PO for the same party: 409, then
  saved with confirm and a warning` · `the same PO for another party saves` · `amending a quantity and a rate is audited before and after`
  · `closing one line short leaves the order open; closing the order shows closed; reopening shows open` · `an order with nothing billed is
  cancelled` · `a viewer cannot make one` · `another book's party is refused` · `removing a billed line closes its remainder short and warns
  order_line_kept; removing a line only a draft names is 409` (the invoices name the line through `order_line_id`, which Tasks 6–7 already
  save).
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** the module and the eight routes. **Step 4: Run** — PASS.

### Task 9: Billing against orders, and the posting's lock

**Files:**
- Modify: `server/src/ga-trade-rows.js` (`gaTradeFacts` fills `orderLines` for the form's `order_line_id`s, the figures leaving out this
  voucher's own draft rows)
- Modify: `server/src/ga-arap-build.js` (the order checks below)
- Modify: `server/src/ga-sales-orders.js` (`gaTradeOnPost`), `server/src/ga-post-hooks.js` (`gaAfterPost` returns its warnings),
  `server/src/ga-vouchers.js` (`gaPostLocked` returns `warnings.length ? { ...posted, warnings } : posted`)
- Test: `server/src/ga-trade-build.test.js`, `server/src/ga-pg-sales-orders.test.js`

**Interfaces:**
- Consumes: `GA_ORDER_FIGURES_SQL` (Task 8). Produces: `ctx.orderLines` entries `{ id, order_id, order_no, party_ledger_id, order_status,
  line_closed, item_source, item_id, rate, unit, pending_e3, drafts_e3 }`; `gaTradeOnPost(qc, oc, voucher) -> warning[]`.
- Build checks for a line with `order_line_id`: not in `ctx.orderLines` → problem; another party's, or a cancelled order's → problem (R9).
  Warnings: `order_item` (another item), `order_over` (qty past pending: `bills N over the pending M`), `order_rate`, `order_unit`,
  `order_closed`, `order_no_qty`, `order_on_drafts` (other drafts bill this line).
- `gaTradeOnPost`: for a sales voucher, its rows' order lines are locked `SELECT … FOR UPDATE ORDER BY id`; the figures are read again
  (they now count this posting); every line billed over warns `order_over_posted`. Order edits (Task 8) lock the same lines, so a posting
  and an edit take turns.

- [ ] **Step 1: Write the failing tests** — pure: each warning and problem above on `ctxOf({ orderLines })`. Pg:
  `6,000 billed of 10,000 leaves 4,000 pending` · `a draft's 3,000 shows on drafts and leaves pending alone` · `billing 5,000 against
  4,000 pending warns on save and on posting (voucher.warnings has order_over_posted), and the order shows 1,000 over` · `reversing the
  first invoice puts its 6,000 back` · `another party's order line and a cancelled order's are refused` · Review Focus 1: `a draft saved,
  the line closed short, the draft saved again warns order_closed; with the order cancelled the save is refused` · pin: `gaTradeOnPost and
  gaUpdateOrder lock order lines FOR UPDATE ORDER BY id` (source text).
- [ ] **Step 2: Run** both files — FAIL. **Step 3: Implement.** **Step 4: Run** both, plus `ga-pg-vouchers.test.js` (the posting's answer
  gained a field) — PASS.

### Task 10: Notes against an invoice's lines, and the purchase side

**Files:**
- Modify: `server/src/ga-trade-rows.js` (`againstLines`: the against voucher's rows, each with what other posted notes already took:
  `noted_e3`, `noted_paise`)
- Modify: `server/src/ga-arap-build.js` (the note checks); `server/src/ga-arap.js` (`gaArapAgainstOf` adds `rows`, the invoice's line rows,
  for the note form to offer)
- Test: `server/src/ga-trade-build.test.js`, `server/src/ga-pg-trade-docs.test.js`

**Interfaces:** an `against_line_id` not among `ctx.againstLines` → problem `isn't a line of <number>`. Warnings: `note_over_qty` (qty past
the line's qty less earlier notes), `note_over_value` (a value-only line past the line's value less earlier notes), `note_qty_no_line` (a
quantity line on a note against an invoice that has no rows). Ledgers come from `gaPurposeOfKind` (Task 6), so credit notes take
`sales_return` rules and debit notes to vendors `purchase_return`.

- [ ] **Step 1: Write the failing tests** — `a credit note of 1,000 returned against line 1 names it and posts to the sales-returns
  ledger` · `a second note for 9,500 of a 10,000 line warns note_over_qty` · `a value-only note (a rate difference) has no quantity and no
  warning` · Review Focus 2: `a note against an invoice imported from Tally (no rows) with a quantity line warns note_qty_no_line and posts`
  (the invoice made in the test with `gaCreateTaxedDraft(…, { source: 'import' })`, `source_type: 'tally'`, then `gaSubmitVoucher`) ·
  `a vendor debit note against a bill's line posts to purchase returns` · `a purchase bill with a supplier address in 06 carries that GSTIN
  and IGST`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS.

## Phase D — The switch from Tally, the import and the IRP

### Task 11: The switch in Setup › Numbering

**Files:**
- Modify: `server/src/ga-numbering.js` (extract today's insert-or-update of `gaSaveSeries` into `gaUpsertSeries(qc, oc, spec, actor)`;
  add `gaSwitchView`, `gaSaveSwitch`)
- Modify: `server/src/routes/ga-core.js` (the two routes); `client/src/components/general-accounting/core/NumberingSeries.jsx` (a "Switch
  from Tally" `GaDialog`)
- Test: `server/src/ga-pg-trade-switch.test.js` (`gaTradeBoot('trade-switch', { settings: true })`); `server/src/ga-setup-ui.test.js`
  (source pins for the dialog)

**Interfaces (Produces):**
- `gaSwitchView(rd, bookId) -> { date, year, series: { sales, credit_note, debit_note }, top: { sales } }` — `top.sales` is the highest
  counter of the sales series' text in the books (`gaTopCounter`'s sum).
- `gaSaveSwitch(qc, oc, { book_id, date, sales, credit_note, debit_note, reason }, actor)` — admin only (the route asks `'admin'`); `date`
  is the 1st of a month inside an open year of the book; each series `{ prefix, suffix, width, start_no }` goes through `gaUpsertSeries`
  with every check `gaSaveSeries` makes (`gaSeriesCheck` refuses digits only; `gaSeriesConflicts`), under the configuration lock `764103`;
  then `ga_arap_settings.own_invoicing_from = date` (upsert). Audit `'numbering_switch'` `'set'` with before and after.
- Screen: date, three rows (prefix, suffix, width, first number), the books' highest sales number as a hint, the line `Count Tally's
  cancelled invoices too: the first number is one past Tally's last invoice.`, a reason; Save for admins only.

- [ ] **Step 1: Write the failing tests** — `an admin sets the date and the three series together, and the view shows them` · `a date
  that isn't the 1st is refused` · `a debit-note series of digits only is refused, and nothing is saved` · `a non-admin is refused` · `after
  the switch a sales invoice posts as CI/26-27/0666 (start 666)` · `a sales invoice dated the day before warns before_switch`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** it with `ga-pg-core.test.js` (the series path moved) — PASS.

### Task 12: What the Tally import keeps, and the clash guard

**Files:**
- Modify: `server/src/ga-vouchers.js` (`gaCols` + `issued_number`; `gaCreateTaxedDraft` takes `spec.issued_number` only with
  `source === 'import'` and type `sales`, else 400; `gaPostLocked` numbering below; `gaReverseReplace` does not copy `issued_number`)
- Modify: `server/src/ga-migration.js` (`gaMigContext`, `gaMigCheckVoucher`, `gaMigCommitRow`)
- Test: `server/src/ga-migration.test.js` (pure; `fakeContext()` gains `numbersHeld`, `docNumbersHeld`, `switchFrom`),
  `server/src/ga-pg-migration.test.js`

**Interfaces:**
- `gaPostLocked` numbering, in this order: `v.issued_number` → `gaKeptNumber(oc, v)` (any voucher whose `upper(number)` equals it and isn't
  this one → 409 `GA_NUMBER_TAKEN`, naming its number, type, date and book); an import (`GA_IMPORT_SOURCES`) → the default
  `nextNumber(ctx.prefix, …)`, never `gaSeriesFor`; anything else as today. `gaCheckGstNumber` still runs.
- `gaMigCheckVoucher`: `plan.issued_number = chosen === 'sales' ? row.number || null : null`; `plan.reference` unchanged (line 752). After
  the duplicate checks, an error `NUMBER_TAKEN` (status `'error'`): a sales row whose number `ctx.numbersHeld` holds (posted numbers, and
  `issued_number` of drafts and submitted ones, any book, not the row's own `source_key`); a credit note whose number `ctx.docNumbersHeld`
  holds as the document number (`gaDocNoOf`) of another credit note of this book in the same financial year. Message: `<number> is already
  <holder number> (<type>, <date>[, book <code>]): two documents can't share a number. Cancel one of them where it was made, then check
  again.` A warning `AFTER_SWITCH` for a sales invoice, credit or debit note dated on or after `ctx.switchFrom`: `Tally issued this on
  <date>, after General Accounting took over on <switch>. It is imported because it was really issued: check why it was made in Tally.`
- `gaMigCommitRow` passes `issued_number: plan.issued_number` to `gaCreateTaxedDraft`.

- [ ] **Step 1: Write the failing tests** — pure: `a sales row keeps its number to issue; a credit note's stays only its reference` ·
  `a sales row whose number the books hold is an error NUMBER_TAKEN with no plan` · `a credit note whose number is another credit note's
  in the same year is NUMBER_TAKEN; in another year it imports` · `a debit note is never checked for its number` · `a row on or after the
  switch warns AFTER_SWITCH and stays ok`. Pg: `with a sales series set, imported sales invoices post with Tally's numbers, a credit note and
  a debit note with the default numbering and Tally's number as reference` · `a GA invoice posted after the import takes one past the
  highest imported number, even with first number 1` · `a Tally invoice whose number a GA invoice holds isn't imported` · `re-entering an
  imported invoice gives the replacement a default number`.
- [ ] **Step 2: Run** both — FAIL. **Step 3: Implement.** **Step 4: Run** both, plus `ga-pg-vouchers.test.js` — PASS.

### Task 13: Party addresses from the Tally ledger import

**Files:**
- Modify: `client/src/lib/general-accounting/tally-xml.js` (`gaTallyLedgerOf` keeps every `LEDMAILINGDETAILS.LIST` set as `mailing: [{
  applicable_from, name, lines, state, pin }]` and every `LEDGSTREGDETAILS.LIST` as `registrations: [{ applicable_from, gstin, state }]`;
  the latest still fills today's fields)
- Modify: `server/src/ga-migration.js` (`gaCleanLedgerRow` keeps `addresses`; `gaMasterRowOut` shows them; `gaMigCommitMaster` inserts
  them into `ga_party_addresses`, `source 'tally'`, for a party ledger it creates)
- Modify: `docs/ga-samples/demo-tally-masters.xml` (one invented ledger with two mailing sets in two states and two registrations)
- Test: `server/src/ga-migration.test.js`, `server/src/ga-pg-migration.test.js`

**Interfaces:** an address from a mailing set: `label` `Tally address 1`, `2` … oldest first; `print_name` the mailing name; `line1` the
first address line; `line2` the lines between, joined by `', '` (≤100); `place` the last line when there are two or more; `state_code`
`gaMigStateCode(state)`; `pin`; `gstin` the registration of the same state, else the ledger's. The latest set is the billing and shipping
default. Proposed, reviewed with the rest of the import (§8.17).

- [ ] **Step 1: Write the failing tests** — `a ledger with two mailing sets stages two addresses, the latest the default, each with its
  state's GSTIN` · pg: `committing the masters gives the created ledger its two addresses`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** both — PASS.

### Task 14: The IRN and e-way bill fed from the document, and the two IRN guards

**Files:**
- Modify: `server/src/ga-gst-docs.js` (`gaWhyNot`; new `gaDocDetailsFromRows`, `gaMergeDetails`, `gaIrpRecordMatches`, `gaLostAnswer`;
  `gaIrnGenerate`, `gaEwbGenerate`, `gaKeepDuplicateIrn`, `gaGstDocsView`; the vehicle branch of `gaKeepEwbChange`)
- Modify: `server/src/ga-compliance-gst.js` (`gaEinvoiceData`'s lines carry the tax row's `line_no`)
- Modify: `client/src/lib/general-accounting/compliance.js` (`gaIrpJson`: `ShipDtls`, `DispDtls`, `UnitPrice` from `l.price`, R11)
- Test: `server/src/ga-gst-docs.test.js`, `server/src/ga-pg-gst-docs.test.js`

**Interfaces:**
- `gaWhyNot(v, kind)`: after the kind check, a voucher with `source_type` in `GA_IMPORT_SOURCES` → `{ code: 'GA_GST_DOC_IMPORTED', text:
  '<An IRN…>: this voucher was imported from Tally (or a spreadsheet), which made its <IRN> or chose not to. A second request would put a
  second document on the GST portal.' }`. Both generates and the docs view already call it.
- `gaDocDetailsFromRows(rows, doc) -> details` (pure; `rows` is `gaArapRowsOf`'s answer; `gaDocDetailsOf`'s shape plus `ship_to`,
  `dispatch_from`): the buyer from the effective `bill_to` (address = line1 and line2 joined, place, pin); each `doc.lines[i]` matched to the row whose `voucher_line_no` equals
  its `line_no`: `{ qty, unit: row.uqc, price: row.rate }`; `ship_to` only when not `gaSameAddress` with the bill-to; `dispatch_from`
  likewise against the seller.
- `gaMergeDetails(fromRows, asked)` — what the request body brings wins field by field; nothing asked → the rows'.
- `gaIrpJson`: `ShipDtls { Gstin, LglNm, Addr1, Addr2, Loc, Pin, Stcd }` and `DispDtls { Nm, Addr1, Addr2, Loc, Pin, Stcd }` when given;
  `UnitPrice` = `l.price` when given; a quantity is asked only for a goods line of an invoice (R11).
- `gaIrpRecordMatches(named, { date, buyer_gstin, total_paise }) -> boolean` (pure) — reads the middle part of `named.signed_qr` (base64url
  JSON; a `data` string inside is parsed too): `DocDt` (DD/MM/YYYY) = the date, `BuyerGstin` = the GSTIN (ignoring case), `Math.round(
  TotInvVal * 100)` = the total.
- `gaLostAnswer(oc, { bookId, requestId, subject, mode }) -> boolean` — an earlier `ga_gst_requests` row, `system 'irp'`, `operation
  'irnGenerate'`, same subject and mode, `id < requestId`, status `'sent'` or `'failed'`, or `'accepted'` with `error_code 'GA_NOT_KEPT'`.
- `gaKeepDuplicateIrn` keeps the IRN only when `gaLostAnswer` or `gaIrpRecordMatches`; otherwise it keeps nothing, and `gaIrnGenerate`'s
  catch throws 409 `GA_IRN_NUMBER_USED`: `The IRP already has an IRN for <doc no> (<irn first 12>…), and General Accounting can't tell it
  is this invoice's, so nothing is kept. If this invoice was e-invoiced elsewhere, record it there; if another document took this number,
  the numbering must be put right.` The keep-step names stay as `ga-gst-docs.test.js` lists them (no new `gaKeep*`).
- `gaGstDocsView` adds `document: { details }` (the effective details, or null) for the e-way bill dialog's prefill.
- `gaKeepEwbChange`, vehicle: with a details row, it also inserts a `ga_arap_detail_updates` row `{ vehicle_no }`, reason `Vehicle changed
  on the e-way bill`, source `'ewb'`, in the same transaction.

- [ ] **Step 1: Write the failing tests** — pure: `details from rows: the bill-to's address with its latest update, each item's qty, UQC
  and rate by line number, no ship-to when it is the bill-to` · `asked details win over the rows'` · `a value-only credit note line sends
  Qty 0 and asks nothing` · `the stand-in's and NIC's QR shapes both match on date, GSTIN and total; another total does not`. The pins at
  lines 239–292 of `ga-gst-docs.test.js` stay as they are: no new provider call, no new `gaKeep*` step. Pg: `an invoice with rows gets its IRN with no details sent, its buyer address and
  quantities from the document` · `an imported voucher is refused GA_GST_DOC_IMPORTED and no request is logged` · `a 2150 for a number
  another document used keeps nothing (409 GA_IRN_NUMBER_USED)` (seed the stand-in first with that document number, another buyer and
  total) · `a 2150 matching this invoice's date, buyer and total keeps the IRN` · `a 2150 after this voucher's own lost answer keeps it` (the
  file's `fault()` helper makes the lost answer) · `an e-way bill vehicle change writes a dispatch update`.
- [ ] **Step 2: Run** both — FAIL. **Step 3: Implement.** **Step 4: Run** both, plus `ga-gst-returns.test.js` — PASS.

## Phase E — After posting

### Task 15: Dispatch updates, and Cancel and re-enter

**Files:**
- Modify: `server/src/ga-trade-rows.js` (`gaArapDispatchUpdate`; `gaArapWriteRows` gains `{ copyOf: voucherId }`)
- Modify: `server/src/ga-arap.js` (`gaArapReenter`); `server/src/routes/ga-arap.js` (the two routes, in its header list)
- Modify: `client/src/lib/writeOnce.js` (`MINTING_POSTS` + `'/general-accounting/arap/entries/:id/reenter'`, in sorted place)
- Test: `server/src/ga-pg-trade-docs.test.js`; `node --test src/ga-foundation.test.js src/mint-routes-join-once.test.js`

**Interfaces:**
- `gaArapDispatchUpdate(qc, oc, voucherId, { changes, reason }, actor)` — a posted voucher with a details row (else 409 `GA_NOT_POSTED` /
  `GA_BAD_INPUT`); keys of `changes` only from `GA_TRANSPORT_FIELDS`, `bill_to` and `ship_to`, whose keys only from
  `GA_ADDRESS_UPDATE_FIELDS`; anything else (a GSTIN, a state, the place of supply, a line) → 400 `GA_BAD_INPUT`: `<field> is never changed
  after posting: cancel and re-enter the invoice.`; an address change while an IRN or e-way bill is active in any mode → 409
  `GA_DOC_ACTIVE`. Values through `gaCleanDetails` and `gaCleanAddress` (Task 6, Task 4). The details row is locked `FOR UPDATE`; the update row stores the
  changed fields' effective values as `before`. No period check. Audit `'arap_entry'` `'dispatch_update'`.
- `gaArapReenter(qc, oc, voucherId, { date, reason, confirm_portal = false }, actor)` — an entry made on a form; an active IRN or e-way bill
  and no `confirm_portal` → 409 `GA_DOC_ACTIVE` with `{ einvoice: { can_cancel, cancel_until }, ewaybill }` (the screen offers the existing
  cancel within 24 hours; after that it says `a credit or debit note is the right correction; going ahead anyway leaves General Accounting
  and the GST portal disagreeing`); with it, a warning `portal_disagrees`. Then `gaReverseReplace`, the original's form copied as the
  replacement's form row, and `gaArapWriteRows(qc, { copyOf: voucherId, … })` (the copy's lines are the original's, so its rows are too).
  Answers `{ reversal, replacement, warnings }`.

- [ ] **Step 1: Write the failing pg tests** — `a vehicle change after posting shows in the entry's effective details; the form is
  untouched; one update row` · `a PIN change applies on top` · `a GSTIN or the place of supply is refused` · `with an active test IRN an
  address change is 409, a vehicle change is fine` · Review Focus 5: `after the IRN is cancelled the address changes; an active e-way bill
  still blocks it` · `an update row refuses UPDATE and DELETE` · Review Focus 3: `re-entering an invoice that billed an order puts the
  quantity back on the order, and the replacement draft has its own form and rows, order link kept, its quantity on drafts` · `re-entering
  with an active IRN is 409; with confirm_portal it goes ahead with a warning`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** the pg file and the two pure pins — PASS.

### Task 16: The ERP integration next to GA's own entries

**Files:**
- Modify: `server/src/ga-integrations.js` (`gaIntCleanRule` takes `confirm_double_booking`; `gaIntSaveRule` checks on switching on)
- Modify: `server/src/ga-arap.js` (`gaArapCreateEntry`: the first own entry check)
- Modify: `server/src/ga-search.js` (`gaAttention` gains `double_booking`), `client/src/components/general-accounting/shell/model.js`
  (`GA_ATTENTION_CHIPS` gains `{ id: 'double_booking', label: 'Booked twice?', field: 'double_booking', to: 'integrations', urgent: true }`)
- Test: `server/src/ga-pg-integrations.test.js`, `server/src/ga-pg-trade-docs.test.js`

**Interfaces:**
- Own entries of a kind = `ga_arap_forms` rows of that kind whose voucher isn't discarded (`GA_OWN_KINDS_OF_SOURCE`, Task 2).
- Switching a source on (`clean.enabled && !before?.enabled`) in a book with own entries of its kind: an admin with `confirm_double_booking:
  true` goes ahead (audited with the confirmation); anyone else → 409 `GA_DOUBLE_BOOKING`: `<n> own <sales invoices> are in this book:
  turning this on books the ERP's as well, so the same sale would be booked twice. An admin confirms to go ahead.`
- The first own entry of a kind where a matching source is on: the same 409 unless an admin sends `confirm_double_booking: true`; later
  entries warn `double_booking` (R10).
- `gaAttention().double_booking` (null when scoped): `{ count, months }`, the months where a posted, unreversed ERP-sourced voucher of a
  source and an own entry of its kind both fall.

- [ ] **Step 1: Write the failing pg tests** — `switching sales.invoice on next to an own invoice is refused, then done by an admin with
  confirm` · `the first own invoice where the source is on needs an admin's confirm; the second warns` · `the attention strip counts the
  month that has both`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** both — PASS.

## Phase F — Reports

### Task 17: The reports' data, and the GSTR-1 HSN summary's quantities

**Files:**
- Create: `server/src/ga-trade-reports.js`
- Modify: `server/src/routes/ga-reports-ext.js` (three routes), `server/src/ga-reports-ext-export.js` (`GA_EXPORT_REPORTS` gains
  `pending_orders`, `item_register`, `waiting_items`, each `{ title, run, sheets, period }`)
- Modify: `server/src/ga-compliance-gst.js` (`gaGstRows`: `LEFT JOIN ga_arap_lines al ON al.voucher_id = v.id AND al.voucher_line_no =
  t.line_no`, giving `qty_e3`, the line's UQC first, `has_row`; the `hsn_qty` problem), `client/src/lib/general-accounting/compliance.js`
  (`gaGstr1` sums quantities in thousandths, signed by the voucher kind)
- Test: `server/src/ga-pg-trade-reports.test.js` (`gaTradeBoot('trade-reports', { settings: true })`), `server/src/ga-gst-returns.test.js`

**Interfaces (Produces):**
- `gaPendingOrdersReport(bookId, { party, item, overdue, asOn })` → `{ rows: [{ order_id, order_no, order_date, party_name, line_id,
  item_name, item_code, ordered_e3, billed_e3, drafts_e3, closed_e3, pending_e3, rate, pending_value_paise, due_date, days_overdue }],
  totals }` — open lines with pending > 0.
- `gaItemRegisterReport(bookId, { side, from, to, by = 'line' })` — `side` `'sales'` (sales invoices) or `'purchase'` (purchase bills,
  expense lines too); `by` `'line' | 'item' | 'party' | 'month'`; a line: date, number, party, item (or ledger) name, qty, unit, rate,
  taxable, tax heads, total.
- `gaWaitingItemsReport(bookId, { from, to })` — rows with `erp_missing`, drafts included, with the voucher's number and status.
- GSTR-1: an HSN row's quantity is the sum of its line rows' quantities; the `hsn_qty` problem only when goods rows (HSN not `99…`) have no
  line row: `<n> entries have no item lines in General Accounting (made before own invoicing, or imported): fill their quantities in the HSN
  summary from those invoices before uploading.`

- [ ] **Step 1: Write the failing tests** — pure: `the HSN summary sums row quantities and takes the row's UQC; a credit note takes them
  away` · `no problem when every goods row has a line`. Pg: `pending orders lists open lines with figures and filters to overdue` · `the
  item-wise sales register by item totals quantity and value` · `the purchase register shows the expense line beside the item line` · `a
  flagged ledger line is on the waiting list` · `each exports through POST /general-accounting/exports/report`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** both, plus `ga-compliance.test.js` — PASS.

### Task 18: The reports' screens

**Files:**
- Create: `client/src/components/general-accounting/reports/PendingOrders.jsx`, `ItemRegister.jsx` (prop `side`), `WaitingItems.jsx`
- Modify: `client/src/lib/general-accounting/reports-ext.js` (tabs `'pending-orders'`, `'sales-items'`, `'purchase-items'`,
  `'waiting-items'`), `client/src/pages/general-accounting/Reports.jsx` (lazy imports and the switch),
  `client/src/components/general-accounting/shell/model.js` (`GA_REPORT_GROUPS` entries under Display More Reports; letters free, never G)
- Test: `server/src/ga-trade-ui.test.js` (source pins)

Each report is `ReportFrame` + `useReport(url)` + a table whose rows open on Enter, as `Register.jsx` does. Pending orders: party, item and
overdue filters; Enter opens the order; a **Bill** button on a line opens a sales invoice with that line (`preset: { party_ledger_id,
from_order_lines: [line_id] }`, Task 19).

- [ ] **Step 1: Write the failing pins** — `each new tab has its component and a Reports entry` · `the export ids are GA_EXPORT_REPORTS
  keys` · `rows open on Enter`. **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** `ga-trade-ui.test.js`, `ga-shell.test.js`,
  `ga-keys.test.js`, `ga-reports-ext.test.js` — PASS.

## Phase G — The screens

### Task 19: The bill form: item lines, From orders, addresses and details

**Files:**
- Create: `client/src/components/general-accounting/trade/ItemPicker.jsx`, `AddressPicker.jsx`, `DetailsPanel.jsx`, `FromOrders.jsx`
- Modify: `client/src/components/general-accounting/arap/EntryForm.jsx`, `client/src/lib/general-accounting/keys.js`,
  `server/src/ga-keys.test.js` (`SCOPE_FILES`), `server/src/ga-arap.test.js` (its file scan gains the four)
- Test: `server/src/ga-trade-ui.test.js`

**What the form does** (§8.8, §8.16):
- **Line grid:** "Item or ledger" per line — `ItemPicker` (reads `/trade/items`, opens on the party's products for sales and on materials
  for purchases; **Alt+A** widens to all items), or a ledger through `LedgerPicker` with `canCreate` (Alt+C makes a GA ledger on the spot).
  Columns: Qty, Unit, Rate, Amount, HSN/SAC, UQC, GST; a second row per line for line text, packages and, on a ledger line, the tick "an
  item the ERP doesn't have yet". Picking an item fills HSN, unit and UQC from its `fill`; the ledger stays blank for the rule, and the
  preview's `items[i].ledger_name` shows where it posts. Enter moves across a line, then down; Enter on a blank item of a new line leaves
  the grid for the next section. A party with no ERP customer link (`no_customer`): the picker says `This party has no products: link its
  ledger to an ERP customer in the ledger master, or bill it on a ledger line.`
- **Notes** (§8.9): once the invoice or bill is picked, its line rows (`against.rows`) are offered; each becomes a value line (an amount,
  no quantity) or a quantity returned at the invoice's rate, which can be changed, with `against_line_id` set. An invoice with no rows
  offers none: the note's lines are value lines.
- **F4 From orders** (sales invoices): `FromOrders` (a `GaDialog`) lists `/sales-orders/pending-lines`; ↑/↓, Space ticks, quantities
  editable, Enter adds the ticked lines with `order_line_id`, item, line text, rate, HSN, unit and UQC. `preset.from_order_lines` opens with
  those lines ticked.
- **Addresses:** `AddressPicker` for bill-to and ship-to (sales) or the supplier's address (purchases), from `ctx.party.addresses`; Alt+C
  adds an address on the spot (`POST /trade/addresses`). Bill-to fills from the default billing address, ship-to from the default shipping
  one, else the bill-to; the supplier's address from the default billing one. The picked address is copied onto the form and can be changed
  there for this document only. Dispatch-from stays blank (the book's own address) unless changed. The place of supply follows the bill-to's
  state; the supplier state follows the supplier address's.
- **Details:** `DetailsPanel` inside More details (Ctrl+I): buyer's order number and date (hidden when lines bill orders), other references,
  payment terms, dispatch. A new invoice prefills the transporter, mode and destination from `ctx.party.last_dispatch`.
- **After posting:** `voucher.warnings` from the submit are shown.
- `GA_SCREEN_KEYS` rows (`'S11'`): F4 and Alt+C under the form's scope; Alt+A and Alt+C under new scopes `'Item picker'` and `'Address
  picker'` (`SCOPE_FILES` → the two files).

- [ ] **Step 1: Write the failing pins** — `EntryForm draws ItemPicker and AddressPicker and binds F4` · `LedgerPicker gets canCreate in
  the line grid` · `DetailsPanel sits in More details` · `the pickers bind under their own scopes` · plus pure tests of `arap.js` state ↔
  form for the new fields (Task 6's helpers) if not already there. **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run**
  `ga-trade-ui.test.js`, `ga-keys.test.js`, `ga-arap.test.js`, `ga-voucher-ui.test.js` and `npm run build -w client` — PASS.

### Task 20: The sales order screens and the Gateway

**Files:**
- Create: `client/src/pages/general-accounting/SalesOrders.jsx`, `client/src/components/general-accounting/trade/SalesOrderList.jsx`,
  `SalesOrderForm.jsx`, `CloseShortDialog.jsx`
- Modify: `client/src/lib/general-accounting/nav.js` (`GA_ROUTES` `{ path: 'sales-orders/*', page: 'SalesOrders', title: 'Sales orders' }`),
  `client/src/components/general-accounting/shell/model.js` (Transactions gains Sales orders; the Vouchers menu's Sales Order, Ctrl+F8,
  opens `sales-orders/new` instead of the ERP's `/orders`; the ERP's orders stay in its "In the ERP" group as `ERP orders`), `keys.js`,
  `ga-keys.test.js`
- Test: `server/src/ga-trade-ui.test.js`, `server/src/ga-shell.test.js`

The list: party filter, status chips Open · Billed · Closed · Cancelled, ↑/↓ and Enter to open. The form: party (customers' ledgers), order
number (the customer's PO, a duplicate asks to confirm), dates, our reference, payment terms, narration; lines by `ItemPicker` with qty, unit,
UQC, rate, amount, HSN, the rule's GST shown read-only, due date, and each line's billed, on drafts, closed and pending. Ctrl+A saves;
Alt+X closes short (`CloseShortDialog`: line or order, reason); reopen and cancel with a reason. Scope `'Sales order'`.

- [ ] **Steps 1–4** as Task 19: pins first (`the route exists`, `the Gateway's Sales Order opens GA's form`, `the keys are bound`), FAIL,
  implement, then the same runs and `npm run build -w client` — PASS.

### Task 21: The masters screens

**Files:**
- Create: `client/src/pages/general-accounting/TradeSetup.jsx` (tabs Item HSN and units · Item posting ledgers · Invoice settings),
  `client/src/components/general-accounting/trade/ItemSettings.jsx`, `LedgerRules.jsx`, `InvoiceSettings.jsx`, `PartyAddresses.jsx`
- Modify: `server/src/ga-arap.js` (`gaArapSaveSettings` and `gaArapSettings` carry `bank_details_printed`; `gaArapLetterhead` returns it)
- Modify: `client/src/components/general-accounting/LedgerForm.jsx` (`PartyAddresses` for a party ledger; the ERP suggestion fills a new
  address unsaved), `nav.js` (`GA_ROUTES` `'trade-setup/*'`), `shell/model.js` (`GA_MASTER_SECTIONS` gains the three, cap `ledger`)
- Test: `server/src/ga-trade-ui.test.js`

Item HSN and units: kind defaults (product types, material categories, tool families) and per-item overrides (found through `/trade/items`
with scope all). Item posting ledgers: the rules (purpose, supply, rate, ledger, active) and the "GST follows the goods" tick per ledger.
Invoice settings: bank details as printed (free text, the note `Printed on every invoice. General Accounting's bank accounts still keep only
the last four digits.`), terms and declaration, saved through the existing `PUT /general-accounting/arap/settings` (`bank_details_printed`
≤1000 characters, audited as today; `own_invoicing_from` is never written here, only by Task 11's switch).

- [ ] **Steps 1–4** as Task 19, with a pg case added to `ga-pg-trade-masters.test.js`: `bank details as printed save and come back in the
  letterhead`.

### Task 22: The printed tax invoice, and the actions after posting

**Files:**
- Create: `client/src/lib/general-accounting/invoice-print.js`, `client/src/components/general-accounting/arap/TaxInvoicePrint.jsx`,
  `client/src/components/general-accounting/trade/DispatchUpdateDialog.jsx`, `ReenterDialog.jsx`
- Modify: `Prints.jsx` (`InvoicePrint` becomes a re-export of `TaxInvoicePrint`), `ArapWorkspace.jsx` / `EntryDrawer.jsx` (Print one copy or
  all three, IRN, e-way bill, Update dispatch details, Cancel and re-enter), `server/src/ga-arap.js` (`gaArapEntryView` adds `einvoice` —
  the active IRN, ack number and date, signed QR — `ewaybill`, `orders` — each billed order's number and date — `against_doc` — a note's
  original invoice number (`gaDocNoOf`) and date — and `bank_details_printed`), `client/package.json` (`qrcode-generator`, **only after
  Anik says yes**, R6), `server/src/ga-arap.test.js` (file scan)
- Test: `server/src/ga-invoice-print.test.js` (pure), `server/src/ga-trade-ui.test.js`

**Interfaces:** `gaInvoicePrintModel(view, { copy }) -> { title, copy_label, draft, number, boxes, consignee, buyer, items, hsn_summary,
totals, words, tax_words, bank, declaration, signatory }` (pure). `copy` is one of `'ORIGINAL FOR RECIPIENT'`, `'DUPLICATE FOR
TRANSPORTER'`, `'TRIPLICATE FOR SUPPLIER'`; titles `TAX INVOICE`, `CREDIT NOTE`, `DEBIT NOTE`; a draft is `DRAFT: not a tax invoice` with no
number; the HSN summary groups by HSN and rate (integrated tax, or central and state); amounts in words through `client/src/lib/amountWords.js`
`rupeesInWords`; several orders each listed with their dates; a note shows its original invoice's number and date. The print is A4
portrait in the layout of §8.14, one page per copy (`.print-page-break`), the QR drawn from the signed QR string.

**The actions after posting.** The IRN and e-way bill routes exist (`/general-accounting/books/:bookId/gst-link/vouchers/:voucherId/…`), but
no screen calls them yet, so this task adds them to the entry's view, reading `GET …/docs` for their state:
- **Get IRN:** `POST …/irn` with a fresh idempotency key and no details; a `GA_GST_DOC_MISSING` answer opens a small form for its
  `missing` list and sends those as `details`. Shows the IRN, ack number and date. **Cancel IRN** within 24 hours (reason 1–4, remark) →
  `POST …/irn/cancel`.
- **E-way bill:** a dialog prefilled from `document.details` (mode, vehicle, transporter, distance, LR) → `POST …/ewb`; **Change vehicle** →
  `POST …/ewb/vehicle`.
- **Update dispatch details** (`DispatchUpdateDialog`) → `POST /general-accounting/arap/entries/:id/dispatch-update`; the address fields
  are disabled while an IRN or e-way bill is active.
- **Cancel and re-enter** (`ReenterDialog`: date, reason) → `POST /general-accounting/arap/entries/:id/reenter`; on `GA_DOC_ACTIVE` it
  offers Cancel IRN first within 24 hours, and after them says a credit or debit note is the right correction, with **Go ahead anyway**
  (`confirm_portal: true`).
- A voucher imported from Tally shows no IRN or e-way bill button; the docs view's reason (`GA_GST_DOC_IMPORTED`) is shown instead.

- [ ] **Step 1: Write the failing tests** — `three copies, three labels` · `a draft has no number and the draft line` · `the HSN summary
  of a 5% and an 18% line, interstate` · `a credit note names its original invoice` · `amounts in words` · pins: `the print lazy-loads the QR
  library`, `the entry's actions call the dispatch-update and reenter routes`. **Step 2: Run** — FAIL. **Step 3:** ask Anik, then `npm
  install qrcode-generator -w client`; implement. **Step 4: Run** the two files, `ga-arap.test.js`, and `npm run build -w client` — PASS.

## Phase H — The preview

### Task 23: Demo data, and the whole thing in the local preview

**Files:** Modify `server/src/ga-arap.js` (`gaSeedArapDemo` gains, through the same functions as the screens: kind defaults, ledger rules,
the freight mark, two addresses on a demo customer, a demo sales order, an invoice billed from it with transport, a value-only credit
note — all on the ERP demo seed's existing products and materials, made-up values, nothing written to an ERP table); Test: the demo's own
cases in `ga-pg-arap.test.js` and `ga-pg-gst-link-demo.test.js` (both run `gaSeedArapDemo`) pass, with one new case each: `the demo has a
sales order, an invoice billed from it, and its pending`.

- [ ] **Step 1:** extend the demo seed; run its pg test — PASS.
- [ ] **Step 2:** `npm run verify` at the worktree root — PASS. Then every `ga-pg-trade-*.test.js`, `ga-pg-sales-orders.test.js`,
  `ga-pg-migration.test.js`, `ga-pg-gst-docs.test.js`, `ga-pg-integrations.test.js`, `ga-pg-schema.test.js`, `ga-pg-arap.test.js`,
  `ga-pg-vouchers.test.js` — PASS.
- [ ] **Step 3:** In the local preview (http://localhost:5941/general-accounting, API :4941), through the screens: make a sales order;
  open a sales invoice for its party, F4, bill two lines, add freight, set transport; post; see the order's pending fall; get a test IRN with
  no details typed; print all three copies with the QR; update the vehicle; see the pending orders report; re-enter the invoice and see the
  pending rise. Screenshots for the handoff. Nothing is committed.
