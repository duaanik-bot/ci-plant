# Gateway cards and charts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** General Accounting's Gateway becomes a dashboard of pressable cards (same names, letters and keys) with four charts.

**Architecture:** One read endpoint answers month series and ageing from the reports' own figures; a pure helper module does the
chart arithmetic (scales, ticks, compact rupees, grid neighbours); `GaMenu` gains a cards layout; `GatewayCharts.jsx` draws SVG.

**Tech Stack:** Express + Postgres (server), React 18 + Tailwind + lucide-react (client), node:test.

**Spec:** `docs/superpowers/specs/2026-11-20-ga-gateway-cards-charts-design.md`

## Global Constraints

- No `git commit`, no push, no deploy (project CLAUDE.md). Commit steps below are replaced by "leave on disk".
- No new npm dependency. Client code: no `Object.hasOwn`, no `.at(`, storage only via `lib/safeStorage.js`, server only via `api.js`.
- Names, letters, keys and targets of `GA_MENUS.gateway` unchanged (`server/src/ga-shell.test.js` pins them).
- Chart colours (validated): sales `#2a78d6`, purchases `#eb6834`, loss `#e34948`, profit `#2a78d6`; ageing ramp
  `#86b6ef #5598e7 #2a78d6 #1c5cab #104281`; grid `#e1e0d9`, baseline `#c3c2b7`. Bars ≤ 24px, 4px rounded data-end, 2px gaps.
- Money in integer paise; dates `YYYY-MM-DD` text.

## Review Focus

1. A book with nothing posted in the months shown (or months before the books begin): every series 0 → charts draw an empty
   state, never NaN, never a zero-height scale. (Task 2 tests `gaChartScale(0)`.)
2. Profit all losses or all profits → the zero line sits at the top or bottom, bars still inside the plot. (Task 2.)
3. A session period longer than 12 months, or one starting after the current date → last 12 months; `from > on` → 400. (Task 1.)
4. A login limited to some departments → 200 `{ available: false }`, no figures computed, no error toast. (Task 1.)
5. Crores and negatives in labels: `gaCompactINR(-56276917)` → `−₹5.63L`, `gaCompactINR(1234567890)` → `₹1.23Cr`. (Task 2.)

---

### Task 1: The chart data (server)

**Files:**
- Create: `server/src/ga-gateway.js`
- Modify: `server/src/routes/ga-shell.js` (one route), `server/src/ga-reports-ext.js` (export nothing new; reuse exports)
- Test: `server/src/ga-gateway.test.js` (pure), `server/src/ga-pg-shell.test.js` (one new test)

**Interfaces:**
- Produces: `gaGatewayMonths(from: string, on: string) -> [{ key: 'YYYY-MM', label: 'Apr', from, to }]` (PURE; ≤ 12, last ones;
  throws gaBad on `from > on`); `gaGatewayCharts(bookId, grant, { on, from }) -> { available, reason?, book_id, on, from,
  months, sales_paise[], purchases_paise[], profit_paise[], cash_bank_paise[], totals: { sales_paise, purchases_paise,
  profit_paise }, ageing: { receivable, payable } }` where each ageing is `{ labels, not_due_paise, buckets[], open_paise,
  on_account_paise }`.
- Route: `GET /general-accounting/books/:bookId/gateway-charts?on=&from=` — `gaRequire(req, 'view', bookId, { scoped: 'allow' })`.

- [ ] Test `gaGatewayMonths('2026-04-01','2026-11-20')` → 8 months, last `{ key: '2026-11', from: '2026-11-01', to: '2026-11-20' }`;
  `('2025-04-01','2026-11-20')` → 12 months starting `2025-12`; `('2026-11-21','2026-11-20')` throws `GA_BAD_INPUT`.
- [ ] pg test: as md on the seeded CI book the answer's `sales_paise` sum equals the Sales Accounts total of
  `/reports/profit-loss` for the same range, each `profit_paise[i]` equals `/reports/profit-loss` net profit of that month,
  last `cash_bank_paise` equals the Overview's `tiles.cash_bank.total_paise`, ageing equals `/arap/ageing`'s totals;
  depthead (scoped) → 200 `{ available: false }`.
- [ ] Implement with `gaExtFigures` per month (`mv`, `closing`, `tree.under`), `gaLedgerKinds(...).isCash/isPl`,
  `gaArapAgeing(bookId, { side, asOn: on, buckets: '30,60,90' })`; sales = −Σ mv under 'Sales Accounts', purchases = Σ mv under
  'Purchase Accounts', profit = −Σ mv of P&L ledgers.
- [ ] Run `node --test src/ga-gateway.test.js` and the pg file; PASS. Leave on disk.

### Task 2: Chart arithmetic (client lib, pure)

**Files:**
- Create: `client/src/lib/general-accounting/gatewayCharts.js`
- Test: `server/src/ga-gateway.test.js` (imports the lib by relative path, as other GA tests do)

**Interfaces:**
- Produces: `gaCompactINR(paise) -> string` (₹, K, L, Cr; U+2212 minus); `gaChartScale(min, max) -> { lo, hi, ticks[] }` (nice
  1-2-2.5-5 steps; `lo ≤ 0 ≤ hi`; a 0..0 range → `{ lo: 0, hi: 1, ticks: [0] }`); `gaGridNeighbour(rects, index, dir) -> index`
  (`dir` 'up'|'down': the nearest card on the closest row above/below by centre x; none → `index`).

- [ ] Tests for each, including the Review Focus cases 1, 2 and 5. Implement. PASS.

### Task 3: Cards layout of the menu

**Files:**
- Modify: `client/src/components/general-accounting/shell/GaMenu.jsx` (prop `layout = 'list' | 'cards'`),
  `client/src/components/general-accounting/shell/model.js` (each gateway item gains `icon` (a lucide name) and `blurb`)
- Test: `server/src/ga-shell.test.js` (every gateway item has `icon` and a `blurb` of ≤ 5 words; GaMenu's cards layout binds
  Left/Right to the item before/after and Up/Down through `gaGridNeighbour`)

- [ ] Write the tests; implement; PASS. Letters, Enter, Home/End/PgUp/PgDn, Ctrl+Up/Down unchanged; list layout unchanged.

### Task 4: Charts and the Gateway page

**Files:**
- Create: `client/src/components/general-accounting/shell/GatewayCharts.jsx`
- Modify: `client/src/pages/general-accounting/Gateway.jsx` (header line, strip, charts, cards, one KeyBar; ActionRail goes),
  `server/src/ga-shell.test.js` (the shell file list gains `GatewayCharts`)
- Verify: `npm test`, `GA_PG=1` suites, `npm run build -w client`, `node scripts/build-baseline.mjs --check`, the preview.

- [ ] Charts: sales/purchases paired columns → `reports/sales-register`; cash and bank line + area → `banking`; two tall
  segmented ageing bars → `receivables?tab=ageing` / `payables?tab=ageing`; profit diverging columns → `reports/profit-loss`.
  Hover/focus tooltip lists every series of the month; `sr-only` table of the figures; refetch keeps the picture at 60% opacity;
  `available: false` → no charts section.
- [ ] Browser: md sees cards and charts; arrows, letters and Enter work; a chart opens its report; depthead sees no charts and no
  toast; plant still locked out. Screenshot for Anik.
