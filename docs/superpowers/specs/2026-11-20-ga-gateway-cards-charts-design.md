# Gateway as cards and charts — design (approved 2026-11-20)

Anik: "The Gateway looks quite traditional … give it a modern look like a modern dashboard, keeping our shortcuts and the names
intact … cards instead of this list so that we can just press on it and get things done, giving some graphical charts outside on
the gateway." Approved on the mockup shown in chat ("Yes").

## Approaches

1. **Cards + hand-drawn SVG charts + one chart-data endpoint (picked).** No new dependency; charts drawn in the ERP's own look;
   one request that reuses the reports' own figures (`gaExtFigures`, ledger classification, `gaArapAgeing`), so the Gateway and
   the Profit & Loss never disagree.
2. A chart library (Recharts, Chart.js). Rejected: a new dependency and bundle weight for four small charts, and its look fights
   the ERP's glass panels.
3. Reuse the Overview endpoint. Rejected: it answers tiles (today, the month, the year), not month series, and it is the
   Dashboard's own payload.

## The design

- **Keep:** every Gateway item's name, lit letter, key and target (`GA_MENUS.gateway`), the Attention strip, the shell's keys
  (F2, Alt+F2, F3, F10, Shift+F11, Ctrl+Alt+S, Alt+G, Alt+F, Ctrl+Alt+A, F1), and the shell tests that pin them.
- **Cards:** `GaMenu` gains `layout="cards"`: each group a section, each item a pressable card with an icon, its name with the lit
  letter, a short line (or its live count) and its key. Letters, Enter, Home/End/PgUp/PgDn work as before; Left/Right go to the
  card before or after; Up/Down go to the card above or below on screen. The list layout stays for the menus inside dialogs.
- **Charts** (`shell/GatewayCharts.jsx`), each card pressable to its report:
  - Sales and purchases by month: paired columns, legend with the period totals → Sales Register.
  - Cash and bank at each month end: one line with a soft area, the latest value labelled → Banking.
  - Receivables and payables by age: two tall segmented bars (not due, 0–30, 31–60, 61–90, over 90; one blue ramp), legend →
    Receivables or Payables ageing.
  - Profit by month: columns above and below zero (profit blue, loss red), year-to-date figure → Profit & Loss.
  - Hover/focus shows every series for the month; a hidden table carries the figures for screen readers; a refresh keeps the last
    picture at reduced opacity. Colours: the dataviz reference palette, validated (categorical pair, ordinal ramp).
- **Data:** `GET /general-accounting/books/:bookId/gateway-charts?on=&from=`: the months of the session period up to the current
  date (at most the last 12), sales, purchases and net profit per month, cash and bank at each month end, and both ageings as on the
  date. `gaRequire(req, 'view', bookId)`: a login limited to some departments is refused, and the Gateway draws no charts for it.
- **Layout:** header line (period, date, last entry, roles) → What needs you → charts (2 × 2) → card sections → one key bar with
  the rail's and the verbs' keys (the right rail goes).
