# Gateway first, pop-ups, the list of ledgers, the HSN directory, the income-tax rules — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Gateway block on top in Tally's four columns, every GA pop-up larger and structured (GaDialog), a Tally list of ledgers,
GSTN's HSN/SAC list inside GA with the description as you type, and the income-tax gaps as proposed, sourced rules.

**Architecture:** Client-only for the Gateway, pop-ups and the ledger list (GaDialog replaces the shared Modal inside GA only; the list
reads the existing ledgers and trial-balance routes). The HSN directory is one migration (a shared table and a load log), one server
module, one routes file and a lookup component. The income-tax rules are rows in the existing rules seed, read by the readers that
already exist.

**Tech Stack:** Express + Postgres (embedded locally, `server/ga-dev.mjs`), React 18 + Tailwind + Vite, `exceljs` (already a server
dependency), node:test.

**Spec:** `docs/superpowers/specs/2026-11-21-ga-gateway-ledgers-hsn-incometax-design.md` (read it first; it is the authority).

## Global Constraints

- **No `git commit`, no `git push`, no deploy, no migration applied to any remote database** (CLAUDE.md). Work stays on disk. A
  checklist step that says commit is skipped and noted.
- Supabase scope, if anything ever names a project: `ylbfeptgefzimcqnwphy` only; never `pureflix-ims`. Nothing in this plan needs one.
- Routes: written at column 0 (`r.get(...)` / `r.post(...)`), `gaRequire(req, cap, bookId)` BEFORE any read, errors through
  `next(gaMapDbError(e))`. On Vercel the pool is ONE client: never a pool call (`q`, `one`) inside a transaction — inside `tx((qc, oc) =>
  …)` use only `qc`/`oc`. A network download happens OUTSIDE any transaction.
- Client: no `Object.hasOwn`, no `.at(`, no `crypto.randomUUID`; storage through `safeStorage`. `api.js` toasts any non-OK answer unless
  its code is in `HANDLED_BY`/`HANDLED_CODES` — a code a dialog shows itself must be listed there.
- Test and demo data are fictional only (no real worker, customer or payroll value; invented GSTINs/PANs). The GSTN HSN file is never
  committed or copied into the repository (GSTN's terms; the repository is public); tests build small workbooks in memory.
- Warn, never refuse, on a code outside GSTN's list ("no hard blockers").
- Every seeded rule is PROPOSED; none drives a figure until a second person approves it (existing registry behaviour — keep it).
- Plain words in every on-screen string; Tally's own words where Tally has them. Letter and key labels via `gaKeyLabel`.
- Run tests as `cd server && node --test src/<file>.test.js`; database tests as
  `cd server && env -u DATABASE_URL GA_PG=1 node --test --test-concurrency=1 src/<file>.test.js`; the whole suite `cd server && npm test`;
  the client build `npm run build -w client` from the worktree root; `node scripts/build-baseline.mjs --check` must stay "unchanged".
  NEVER `node --test src/` (a bare directory boots the API).

## Review Focus

1. **Keyboard ownership with GaDialog.** A Gateway or page key must not fire while a GaDialog is open (`gaOverlayOpen()` looks for
   `[data-ci-overlay]`), and Esc must close only the dialog, not the page under it. Test: GaDialog's root carries `data-ci-overlay`.
2. **Letters vs search in menus and the ledger list.** In a menu, a letter opens its item only while the search field is empty and
   unfocused; in the ledger list every printable key goes to the search box. Tests on the pure filter and on the key rule.
3. **Ledger list with a switched-off ledger, an empty book, a department-limited login (no balances), 2,000 ledgers.** Tests on the
   pure row builder.
4. **HSN file edge cases:** codes that lost a leading zero, codes with a space, `_x000D_`, SAC stored as numbers, a duplicate code, an
   unchanged file (same ETag and hash), a code that disappears (inactive, never deleted), a download that fails or times out (the
   upload workaround), two presses at once (one pending load per book at a time). Tests in the HSN task.
5. **Rule rows that a reader cannot read:** every new rule passes `gaRuleParamsProblem`; a tds_rate rule keeps the `rates` shape;
   calendar rules give MM-DD per quarter; IN.TCS.SCRAP v2 reaches the AR/AP forms' context as rate 2 when approved.

---

### Task 1: GaDialog, every GA pop-up moved onto it, menus grouped and searchable

**Files:**
- Create: `client/src/components/general-accounting/shell/GaDialog.jsx`
- Modify: every file under `client/src/components/general-accounting/` and `client/src/pages/general-accounting/` that imports `Modal`
  from the shared `ui.jsx` (about 46): drop `Modal` from that import, add `import Modal from '<relative>/shell/GaDialog.jsx'`; the JSX
  stays `<Modal …>`. Do not touch any file outside those two folders.
- Modify: `client/src/components/general-accounting/shell/MenuDialog.jsx`, `shell/GaMenu.jsx` (search), `shell/model.js`
  (`GA_REPORT_GROUPS`, `gaMenuFilter`)
- Test: `server/src/ga-dialog.test.js` (new), and update `server/src/ga-shell.test.js` where it pins the report list.

**Interfaces:**
- Produces: `export default function GaDialog({ open, onClose, title, children, footer, wide, size, layer, icon: Icon, subtitle, keys })`
  — `size` ∈ `'md' | 'lg' | 'wide' | 'xl'` (`md` default = `max-w-2xl`, `lg` = `max-w-3xl`, `wide` or `wide` prop = `max-w-5xl`, `xl` =
  `max-w-[1400px]`); `keys` = `[{ key: 'Ctrl+A', label: 'Accept' }]` drawn as chips at the foot's left. Portal to `document.body`; root
  carries `data-ci-overlay`; Esc closes (window keydown, as the shared Modal); a click on the backdrop closes; phone tier (`useTier()
  === 'phone'`) renders the shared `Modal` with the same props.
- Produces: `GA_REPORT_GROUPS` (frozen groups: Statements, Books, Registers, Outstanding and planning, Checks — membership exactly as the
  spec §B lists; each item's letter, label, `to` and keywords unchanged) and `GA_REPORT_LIST` = the same items flattened (Go To keeps
  using it). `GA_MENUS.reports` built from `GA_REPORT_GROUPS`.
- Produces: `gaMenuFilter(groups, text) -> groups` (pure, in model.js): items whose label, keywords or hint hold every word of `text`
  (case-insensitive); empty groups dropped; `text` blank returns `groups` unchanged.
- GaMenu gains `searchable` (MenuDialog passes it for every menu with more than six items): a search field above the groups, placeholder
  "Press / to search"; `/` focuses it (binding, scope the menu's); typing narrows via `gaMenuFilter`; ↑/↓ and Enter work on the narrowed
  items from inside the field; Esc in a non-empty field clears it, in an empty field leaves to the dialog's Esc. Letters open items only
  while the field is empty AND not focused.

- [ ] **Step 1: Write the failing tests** in `server/src/ga-dialog.test.js`:
  - `GaDialog: carries data-ci-overlay, portals to body, closes on Esc and backdrop` (source scan of GaDialog.jsx for `data-ci-overlay`,
    `createPortal`, an Escape listener, the backdrop onClick).
  - `GaDialog: sizes md lg wide xl map to max-w-2xl, max-w-3xl, max-w-5xl, max-w-[1400px]` (scan the size map).
  - `every GA pop-up uses GaDialog: no file under components/general-accounting or pages/general-accounting imports Modal from ui.jsx`
    (walk both folders; parse each `import {…} from '…ui.jsx'`; assert `Modal` is not among the names; assert every file whose source
    has `<Modal` imports `…/shell/GaDialog.jsx`). Non-vacuous: assert at least 40 files have `<Modal`.
  - `the ERP's shared Modal is untouched` (ui.jsx's `MODAL_WIDTH` still `{ default: 'max-w-xl', alarm: 'max-w-3xl', wide: 'max-w-5xl',
    xl: 'max-w-[1400px]' }`).
  - `GA_REPORT_GROUPS: five named groups, every old report item in exactly one, letters unchanged` (import model.js; compare to the
    21 items' letters and labels; group names exactly `Statements`, `Books`, `Registers`, `Outstanding and planning`, `Checks`).
  - `gaMenuFilter: words in any order, keywords count, blank is identity, empty groups dropped` (e.g. `'tax audit'` finds Exceptions by
    its keywords; `'register sales'` finds Sales Register; `''` returns the same array).
- [ ] **Step 2: Run** `cd server && node --test src/ga-dialog.test.js` — Expected: FAIL (GaDialog.jsx missing, imports still from ui.jsx,
  `GA_REPORT_GROUPS`/`gaMenuFilter` undefined).
- [ ] **Step 3: Implement** GaDialog (house style of the shared Modal: glass panel, `shadow-modal`, `animate-liquidPop`; head = icon
  tile + title + subtitle + an Esc chip button; body `ci-modal-body` scrolls; foot = key chips left, `footer` right), then move every GA
  import (a script over the two folders is fine; check each file by eye after), then `GA_REPORT_GROUPS`, `gaMenuFilter`, GaMenu's
  `searchable`, MenuDialog (passes `searchable`, `size="lg"` for menus of more than six items, the groups laid out in up to three
  columns, the menu's key in the subtitle, `keys` = ↑↓ move · Enter open · / search · Esc close).
- [ ] **Step 4: Run** `cd server && node --test src/ga-dialog.test.js src/ga-shell.test.js` — Expected: PASS. Then `cd server && npm test`
  — Expected: 0 fail (fix any test that pinned the old flat report menu or a ui.jsx Modal import inside GA; never weaken an assertion
  about behaviour). Then `npm run build -w client` — Expected: built.
- [ ] **Step 5: No commit** (project rule). Ledger the task.

### Task 2: The Gateway block first, and the list of ledgers

**Files:**
- Create: `client/src/lib/general-accounting/ledgerList.js` (pure), `client/src/components/general-accounting/LedgerList.jsx`,
  `client/src/lib/general-accounting/gateway.js` (pure: `gaColumnNeighbour`)
- Modify: `client/src/pages/general-accounting/Gateway.jsx`, `shell/GaMenu.jsx` (`layout="gateway"`), `shell/model.js` (Ledger item,
  Planning's letter and label), `shell/AttentionStrip.jsx` (a compact chip form inside the panel), `shell/ShellKeys.jsx` (`run:
  'ledgerList'`), `components/general-accounting/LedgerStatement.jsx` (the list when no ledger; "Change ledger"),
  `lib/general-accounting/keys.js` only if it lists Gateway letters.
- Test: `server/src/ga-ledger-list.test.js` (new), `server/src/ga-gateway.test.js` (extend).

**Interfaces:**
- Consumes: Task 1's GaDialog (`size`, `icon`, `subtitle`, `keys`); `useBookLedgers(bookId)` (LedgerPicker.jsx); GET
  `/general-accounting/reports/trial-balance?book=<id>&to=<date>&all=1` → `{ ledgers: [{ id, group_id, closing_paise, … }], groups:
  [{ id, name, depth, … }] }` (groups already in chart order); `gaLedgerPath(id, from, to)`; `useGaPeriod()` → `{ date, from, to }`;
  `CreateLedgerModal` (planning/) for Alt+C.
- Produces (ledgerList.js, all pure):
  - `gaLedgerMatches(ledger, words) -> boolean` — every word in name, code, group_name or party_name (case-insensitive).
  - `gaLedgerListRows(ledgers, { groupsInOrder, balances, search, showBalances }) -> rows` — `rows` = `[{ kind: 'group', id, name,
    count } | { kind: 'ledger', ledger, closing_paise | null, off: boolean }]`; groups in `groupsInOrder` order (a group not listed goes
    last, by name), ledgers A–Z inside, switched-off ledgers after the active ones of their group; a group with no row left after
    `search` is dropped; `closing_paise` is null when `showBalances` is false or the trial balance has no figure for it.
  - `gaLedgerListMove(rows, at, how, page = 10) -> index` — `how` ∈ `'down' | 'up' | 'pageDown' | 'pageUp' | 'first' | 'last'`; moves
    only between `kind: 'ledger'` rows; clamps; `at` −1 (nothing lit) goes to the first ledger row.
- Produces (gateway.js): `gaColumnNeighbour(groupSizes, index, dir) -> index` — `groupSizes` e.g. `[3, 2, 4, 7, 7]`; `dir` ∈ `'up' |
  'down' | 'left' | 'right'`; up/down = previous/next in the flat order (clamped at the ends); left/right = same row in the neighbouring
  group, clamped to that group's last item; at the first/last group, left/right stay.
- Produces: `<LedgerList book can on from to mode onOpen onClose />` — `mode` ∈ `'page' | 'dialog'`; `onOpen(ledger)`; in `'dialog'`
  it renders inside GaDialog (`size="lg"`, icon BookOpen, title "List of ledgers", subtitle "<n> ledgers · balances as on <date>", keys
  ↑↓ move · Enter open · Alt+C create · Esc close). The search input has `autoFocus`; Enter on the input opens the lit ledger.
- model.js: Reports gains `item('L', 'Ledger', { run: 'ledgerList', icon: 'ledger', blurb: 'Every ledger, with its balance' })` after
  Profit & Loss (add `ledger: BookText` to GaMenu's icons); Planning becomes `item('U', 'Budgets & planning', { to: 'planning', icon:
  'target', blurb: 'Budgets and departments' })`. Every Gateway letter stays unique and appears in its label.
- ShellKeys: `ledgerList: () => setLedgerList(true)`; renders `<LedgerList mode="dialog" …>`; `onOpen` → `shell.open(gaLedgerPath(id,
  from, to))` for the session period, closing the dialog.

- [ ] **Step 1: Write the failing tests.** `server/src/ga-ledger-list.test.js` (import the client lib by path, as the other `*-ui` tests do):
  - `gaLedgerListRows: grouped in chart order, A–Z inside, switched-off last, counts per group` (two groups given out of name order;
    assert the row order and `count`).
  - `gaLedgerListRows: search narrows by name, code, group and party, and drops empty groups` (`'nor'` keeps "Northwind Remedies"
    and "Northern Board Mills" — invented names — and drops a group with none).
  - `gaLedgerListRows: no balances for a department-limited login` (`showBalances: false` → every `closing_paise` null).
  - `gaLedgerListRows: an empty book gives no rows; 2,000 ledgers build in under 200 ms` (generate 2,000 fictional ledgers).
  - `gaLedgerListMove: skips group rows, clamps, pages, -1 starts at the first ledger`.
  - In `ga-gateway.test.js`: `gaColumnNeighbour walks Tally's list up/down and jumps columns left/right, clamped` (sizes `[3, 2, 4, 7, 7]`:
    from index 1 right → 4; from index 2 (Masters' third) right → 4 (Transactions has 2: its last); from 0 left → 0; from 18 down → 18…
    write the exact expectations); `the Gateway has Ledger on L opening the ledger list, and Budgets & planning on U`; `every Gateway
    letter is unique and lit in its label`; `the Gateway page draws the panel before the charts` (source order in Gateway.jsx: the
    GaMenu element precedes `<GatewayCharts`).
- [ ] **Step 2: Run** `cd server && node --test src/ga-ledger-list.test.js src/ga-gateway.test.js` — Expected: FAIL (modules missing,
  letters old, charts first).
- [ ] **Step 3: Implement** the pure libs, then LedgerList, then GaMenu `layout="gateway"` (the first four groups as column cards side by
  side — `lg:grid-cols-4`, `sm:grid-cols-2` — each with a tinted icon head and item rows: icon, lettered label, count in blue or blurb,
  key chip; the remaining group(s) as a tile row under them; arrows via `gaColumnNeighbour`), the Gateway page (one panel: head chips +
  attention chips + the menu; then charts; then the KeyBar), the compact AttentionStrip, the model change, ShellKeys, and
  LedgerStatement (no ledger → `<LedgerList mode="page" onOpen={l => onPickLedger(l.id)}>`; with a ledger → its name in a "Change
  ledger" button opening `<LedgerList mode="dialog">`).
- [ ] **Step 4: Run** the two test files — Expected: PASS. Then `cd server && npm test` — Expected: 0 fail (update any test that pinned
  Planning's L or the old order, keeping its intent). `npm run build -w client` — Expected: built.
- [ ] **Step 5: No commit.** Ledger the task. (The controller checks the Gateway, the list and a dialog in the browser preview.)

### Task 3: The HSN/SAC directory

**Files:**
- Create: `supabase/migrations/20261121130000_ga_hsn_directory.sql`, `server/src/ga-hsn-directory.js`, `server/src/routes/ga-hsn.js`
  (register it in `server/src/app.js` next to `ga-gst-link`), `client/src/lib/general-accounting/hsn.js` (pure),
  `client/src/components/general-accounting/compliance/HsnLookup.jsx`
- Modify: `client/src/components/general-accounting/compliance/TaxCodesTab.jsx` (HsnModal's code field → HsnLookup; HsnPanel's head:
  the file in use + Check for a new list + Upload the file + a pending load's review; the drawer: the official text and headings),
  `client/src/api.js` (HANDLED_BY for the codes the HSN screens show themselves).
- Test: `server/src/ga-hsn-directory.test.js` (pure), `server/src/ga-pg-hsn-directory.test.js` (GA_PG), `server/src/ga-hsn-ui.test.js`.

**Interfaces:**
- Migration: `ga_hsn_directory (code TEXT PRIMARY KEY CHECK (code ~ '^[0-9]{2,8}$'), kind TEXT NOT NULL CHECK (kind IN ('goods',
  'services')), description TEXT NOT NULL CHECK (btrim(description) <> ''), active BOOLEAN NOT NULL DEFAULT true, added_load_id INTEGER,
  changed_load_id INTEGER)` and `ga_hsn_directory_loads (id identity PK, book_id INTEGER NOT NULL REFERENCES ga_books(id) — the book
  whose user pressed, source TEXT NOT NULL CHECK (source IN ('download','upload')), source_url TEXT, last_modified TEXT, etag TEXT,
  sha256 TEXT NOT NULL, goods_count INTEGER, services_count INTEGER, status TEXT NOT NULL CHECK (status IN ('pending','applied',
  'discarded')), diff JSONB NOT NULL, rows JSONB (the parsed rows while pending; NULL once applied or discarded), created_by_id, created_by,
  created_at, decided_by_id, decided_by, decided_at)`, a partial unique index allowing ONE pending load at a time (all books), RLS on and
  privileges revoked as the other GA migrations do, the guarded realtime ping on `ga_hsn_directory_loads` ONLY (not on the directory: an
  apply writes ~22,000 rows; the loads row's ping is the refresh signal — ledger this as a ruling and update any test that requires a
  ping on every ga_ table with a named exception). Follow `20261121120000_ga_gst_link.sql` for conventions.
- Produces (ga-hsn-directory.js):
  - `GA_HSN_SOURCE_URL = 'https://tutorial.gst.gov.in/downloads/HSN_SAC.xlsx'`, `GA_HSN_PORTAL_SEARCH =
    'https://services.gst.gov.in/services/searchhsnsac'`.
  - `gaHsnParseWorkbook(buffer) -> { goods: [{ code, description }], services: [...], problems: [string] }` (pure, async; exceljs; sheets
    `HSN_MSTR` and `SAC_MSTR` by name, columns by header `HSN_CD`/`HSN_Description` and `SAC_CD`/`SAC_Description`; cleaning per spec §D:
    a code whose digit count is odd (1, 3, 5, 7) gets its leading zero back; inner spaces removed; `_x000D_`, `~` and doubled spaces
    removed from descriptions; numbers read as text; a duplicate code keeps the first and notes the problem; a row with no code or no
    description is skipped with a problem).
  - `gaHsnDiff(current, parsed) -> { added: [{code, description, kind}], changed: [{code, from, to}], gone: [code], counts }` (pure).
  - `gaHsnCheck(qc, oc, { bookId, actor, file: { buffer, source, url, lastModified, etag } }) -> { status: 'up_to_date' | 'pending',
    load }` — inside a tx: one pending at a time (advisory lock), unchanged when the sha256 equals the last applied load's; else parse,
    diff against the directory, insert a pending load with `diff` and `rows`, audit.
  - `gaHsnApply(qc, oc, { bookId, actor, loadId })` — one tx: insert added, update changed, set gone inactive (and a re-appearing code
    active again), mark the load applied, clear `rows`, audit. `gaHsnDiscard(...)` likewise.
  - `gaHsnLookup(rd, text, { limit = 30 }) -> { exact, headings: [{code, description}], under: [...], matches: [...] }` — digits: the
    exact code, its 2/4/6-digit headings that exist, codes starting with it (excluding itself, up to `limit`); words: codes whose
    description holds every word (up to `limit`). Inactive codes are returned marked `active: false`.
  - `gaHsnStatus(rd) -> { current: <last applied load summary> | null, pending: <pending load with diff counts and up to 20 samples per
    kind> | null, counts: { goods, services } }`.
  - `gaHsnDownload({ fetchImpl = fetch, timeoutMs = 20000, maxBytes = 5_000_000 }) -> { buffer, url, lastModified, etag }` — outside any
    tx; a failure throws `gaError(502, 'GA_HSN_DOWNLOAD_FAILED', 'GSTN's file could not be downloaded just now. Download it from the GST
    portal and upload it here.')`.
- Routes (ga-hsn.js; every one `gaRequire` first):
  - `GET /general-accounting/hsn-directory?book=<id>&q=<text>` (view) → `gaHsnLookup`.
  - `GET /general-accounting/books/:bookId/hsn-directory` (view) → `gaHsnStatus`.
  - `POST /general-accounting/books/:bookId/hsn-directory/check` (compliance) → download, then `tx(gaHsnCheck)`.
  - `POST /general-accounting/books/:bookId/hsn-directory/upload` (compliance) → the file the user downloaded (follow how the existing GA
    uploads send a file — Migration / Opening balances — and cap it at 5 MB), then `tx(gaHsnCheck)` with `source: 'upload'`.
  - `POST /general-accounting/books/:bookId/hsn-directory/loads/:loadId/apply` and `/discard` (compliance).
- Produces (hsn.js, pure): `gaHsnKind(code)` ('services' for 99…), `gaHsnHeadingCodes(code)` (`'48191010'` → `['48', '4819',
  '481910']`), `gaHsnQuery(text)` → `{ code } | { words } | null` (digits with spaces removed → code; anything with a letter → words;
  under 2 characters → null), `gaHsnFileText(load)` → `"GSTN's file of 18 Nov 2026"`.
- Produces: `<HsnLookup bookId value onChange onPick />` — the code input; under it, debounced (250 ms), the official description of the
  exact code (or "Not in GSTN's HSN/SAC list — check the code" in amber), its headings, the codes under it as pickable rows, word matches,
  and "Verify on the GST portal ↗" (`target="_blank" rel="noopener noreferrer"`). `onPick({ code, description, kind })`. When no file has
  been applied yet: "GSTN's HSN/SAC list is not loaded yet" (and, with the compliance right, a pointer to Check for a new list).

- [ ] **Step 1: Write the failing tests.**
  - `ga-hsn-directory.test.js` (build workbooks in memory with exceljs; invented descriptions; no network):
    `gaHsnParseWorkbook restores a lost leading zero by the digit count`, `…removes inner spaces and _x000D_ and ~`, `…reads SAC numbers
    as text`, `…keeps the first of a duplicate and says so`, `…finds the sheets and columns by name, not position`, `…refuses a workbook
    without HSN_MSTR with a plain problem`; `gaHsnDiff: added, changed, gone and counts`; `gaHsnDownload: a failed or slow fetch is
    GA_HSN_DOWNLOAD_FAILED; an oversized file is refused` (inject `fetchImpl`).
  - `ga-pg-hsn-directory.test.js`: `first check is pending with every code to add; apply loads them`; `the same file again is up to
    date`; `a second file: changed description updated, gone code inactive, re-appearing code active again`; `one pending load at a
    time`; `lookup: exact code with its headings and the codes under it; words find by description; inactive marked`; `rights: a viewer
    may look up, only compliance may check, upload, apply, discard (403)`; `every check and apply is audited`; `the routes call gaRequire
    before any read` (follow the existing route-scan test pattern).
  - `ga-hsn-ui.test.js`: `gaHsnHeadingCodes`, `gaHsnKind`, `gaHsnQuery` cases; `HsnLookup links to the GST portal's search in a new tab
    with noopener`; `HsnModal uses HsnLookup for its code`; `no file of GSTN's list is in the repository` (walk the repo, excluding
    node_modules and .git, for `HSN_SAC.xlsx` or any `.xlsx` holding a `HSN_MSTR` sheet).
- [ ] **Step 2: Run** the three files (the pg one with `GA_PG=1`) — Expected: FAIL (modules and tables missing).
- [ ] **Step 3: Implement** migration, module, routes (registered), lib, HsnLookup, the TaxCodesTab changes (a picked code fills "What it
  covers" when it is empty or still the previous official text, and sets goods/services), api.js HANDLED_BY for the codes the panel
  shows itself (e.g. `GA_HSN_DOWNLOAD_FAILED` shown in the panel with the upload button beside it).
- [ ] **Step 4: Run** the three files — Expected: PASS. Then `cd server && npm test` and `env -u DATABASE_URL GA_PG=1 node --test
  --test-concurrency=1 src/ga-pg-*.test.js` — Expected: 0 fail. `npm run build -w client`; `node scripts/build-baseline.mjs --check` —
  Expected: built; unchanged.
- [ ] **Step 5: No commit.** Ledger the task. (The controller loads GSTN's real file in the local preview — a public download — and
  checks a lookup on screen.)

### Task 4: The income-tax rules

**Files:**
- Modify: `server/src/ga-tax-rules-seed.js` (a new `GA_SEED_RULES_IT2026` array, included in `GA_SEED_RULES`), `server/src/ga-assets.js`
  (`GA_ITDEP_RULES`: the energy-saving block and IN.ITDEP.COST), the default tax codes (find where `POST
  /general-accounting/books/:bookId/tax-codes/seed` takes its list) only for the new TDS natures that a form can pick.
- Test: `server/src/ga-income-tax-rules.test.js` (new, pure), `server/src/ga-pg-income-tax-rules.test.js` (new, GA_PG).

**Interfaces:**
- Consumes: `gaRuleParamsProblem(area, params)` (ga-compliance.js); `gaSeedTaxRules`; `gaActiveRules`; the AR/AP context
  (`ga-arap.js`: `rules.tcs` / `rules.tds` from active rules); the calendar (`gaCalendarItems`, client `lib/general-accounting/
  compliance.js`; `needs` absent = always on, `'tds'` = books with TDS on).
- Source of facts: `docs/superpowers/specs/2026-11-21-ga-income-tax-research-report.md` (section numbers, rates, dates, official URLs)
  and `…-income-tax-rules-notes.md`. Do not add a figure the report does not give; where it says UNCONFIRMED, the rule says what to
  confirm and its confidence is `needs_professional_confirmation`.
- Produces these rule keys (version 1 unless stated; area in brackets; house style of the existing rows — title, params, applicability,
  effective_from `2026-04-01` unless the report gives another, source_title/url/kind, last_verified_on `2026-11-21`, verified_by
  `'Income-tax research (read on the official page on 2026-11-21)'`, confidence):
  - `IN.TCS.SCRAP` v2 (tcs_rate, supersedes v1): `{ section: '394(1)', table_item: '4', rate: 2, no_pan_rate: 5, goods: 'scrap',
    exempt_with: 'Form 127', when: 'debit_or_receipt_earlier' }` — keep any key the TCS reader already reads (check ga-arap.js and the
    client arap lib before choosing names; the reader's own key wins).
  - `IN.TDS.393.PROF` v2 (tds_rate, supersedes v1): rates 10, variants `technical_services` 2, `royalty` 10, `directors_fees` 10 with
    `threshold_aggregate: null`; threshold 50,000 for the rest.
  - `IN.TDS.393.CONTRACT` v2 (tds_rate, supersedes v1): v1's rates and thresholds unchanged; params add `{ job_work_own_material:
    'goods', manpower_supply: 'work', transporter_nil: { max_goods_carriages: 10, needs: 'declaration with PAN' } }`; applicability says it.
  - `IN.TDS.393.INTEREST_OTHER` (tds_rate) 10%, threshold 10,000; `IN.TDS.393.BENEFIT` (tds_rate) 10%, threshold 20,000.
  - Reference rules (area `other`): `IN.TDS.392.SALARY`, `IN.TDS.393.NONRESIDENT` (with Forms 144/145/146), `IN.TDS.395.CERTIFICATE`,
    `IN.TDS.LATE_FEE` (s.427), `IN.TDS.PENALTY` (s.461), `IN.TDS.FAILURE` (s.448/449), `IN.TDS.RECEIVABLE.GOODS` (customers' 0.1% under
    393 T8(ii), and 1%/2% on job work for customer-supplied board), `IN.IT.TRANSITION` only if IN.TDS.ACT2025 does not already say it.
  - Calendar rules: `IN.TDS.RETURN.F138` and `IN.TDS.RETURN.F144` (needs 'tds', quarterly 07-31 / 10-31 / 01-31 / 05-31, as F140),
    `IN.TCS.RETURN.F143` (needs 'tds', the dates the report gives), `IN.TDS.CERT.F130` (annual 06-15), `IN.TDS.CERT.F131` and
    `IN.TCS.CERT.F133` (quarterly, 15 days after each statement due date: 08-15 / 11-15 / 02-15 / 06-15), `IN.TCS.DEPOSIT` (monthly
    due_day 7, march_due per the report), `IN.IT.ADVANCE_TAX` (quarterly 06-15 / 09-15 / 12-15 / 03-15, `instalments_pct: { Q1: 15, Q2:
    45, Q3: 75, Q4: 100 }`, no `needs`), `IN.IT.RETURN.F26` (annual 09-30, no `needs`), `IN.IT.RETURN.ITR` (annual 10-31, no `needs`).
  - Area `other`: `IN.IT.ADVANCE_TAX.INTEREST` (s.424, s.425), `IN.IT.RETURN.LATE` (belated, revised, updated; fee; interest),
    `IN.ITAUDIT.APPLICABILITY` (s.63), `IN.ITAUDIT.NOT_AUDITED_FEE` (s.428(c)), `IN.ITDISALLOW.TDS_DEFAULT` (s.35),
    `IN.ITDISALLOW.STATUTORY_DUES` (s.37), `IN.ITDISALLOW.EMPLOYEE_PF` (s.29(1)(e)), `IN.ITDISALLOW.RELATED_PARTY` (s.36(2)),
    `IN.IT.COMPANY_RATE` (s.199/200/201, needs_professional_confirmation for tax year 2026-27), `IN.IT.MAT` (s.206),
    `IN.IT.EMPLOYMENT_DEDUCTION` (s.146), `IN.IT.E_PAYMENT_ACCEPT` (s.187).
  - In GA_ITDEP_RULES: `IN.ITDEP.BLOCK.ENERGY` (40%, the Appendix I entry the report names — if it names none, needs_professional_
    confirmation saying so) and `IN.ITDEP.COST` (s.39).

- [ ] **Step 1: Write the failing tests.**
  - `ga-income-tax-rules.test.js`: `every new rule passes gaRuleParamsProblem`; `rule_key + version unique across GA_SEED_RULES and
    GA_ITDEP_RULES`; `every v2 names a v1 that exists`; `verified rules cite an official page (incometaxindia.gov.in, pib.gov.in), the
    date read and who read it`; `needs_professional_confirmation rules say what to confirm`; `IN.TCS.SCRAP v2 is 2%, 5% without PAN,
    none against Form 127`; `IN.TDS.393.PROF v2 has technical 2, royalty 10, directors 10 without threshold`; `the calendar rules give
    the dates of the report` (exact MM-DD per quarter for F138, F143, F144, F131, F133; 06-15 for F130; advance tax 06-15/09-15/12-15/
    03-15 with 15/45/75/100); `the energy-saving block is 40%`; `the list covers every gap of the notes` (assert the presence of each
    rule key listed above — non-vacuous).
  - `ga-pg-income-tax-rules.test.js`: `seeding a book proposes every new rule, and a second seed writes nothing`; `approving IN.TCS.SCRAP
    v2 (by a second person) makes the AR/AP context carry the 2% scrap rate and supersedes v1`; `approved F138 and advance-tax rules put
    their due dates on the compliance calendar`; `a book already seeded before today gets the new rules from the Rules tab's seed`.
- [ ] **Step 2: Run** both — Expected: FAIL (keys missing).
- [ ] **Step 3: Implement** the rows, the asset rules, any default tax codes for new pickable TDS natures; make sure the demo book of
  `server/ga-dev.mjs` gets them proposed on a rebuild.
- [ ] **Step 4: Run** both — Expected: PASS. Then `cd server && npm test` and the GA_PG suite — Expected: 0 fail. Build and baseline as
  before.
- [ ] **Step 5: No commit.** Ledger the task.

### Final

- Whole-change review by a fresh reviewer on the most capable model (no diff exists — nothing is committed — so the reviewer gets the
  file list from the ledger and reads the files), with this plan's Review Focus.
- One fix pass for Critical and Important findings, each RED→GREEN; minors to the ledger.
- The controller: rebuild the preview (`server/ga-dev.mjs`), re-set the demo password, walk the Gateway, a dialog, the list of ledgers,
  an HSN lookup (after loading GSTN's file through the panel) and Compliance › Rules in the browser; update the handoff and memory.
