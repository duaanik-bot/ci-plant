# General Accounting's Module Bar — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to
> implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace General Accounting's 15-pill captioned bar with one slim row (seven tabs + More) whose highlight slides, and make
every switch between screens hold the page on show until the next one is ready, so nothing blanks, half-draws or jumps.

**Architecture:**
- **The bar.** `GaNav` draws one row from two lists in `nav.js`; tabs that don't fit move into More. Its highlight is one moving
  element, shared with `GroupedTabs` through `useSlidingPill` in `ui.jsx`.
- **The switch.** A new shell piece, `GaScreens`, keeps a short keyed list of screens:
  - the shown one;
  - one being prepared, unseen, over it;
  - or, for voucher entry, a page underneath and voucher entry over it.

  The list is decided by pure rules in `screens.js`. The swap happens when the new screen's code is in and the server requests it
  started have settled (counted in `requestWatch.js` and `codeWatch.js`), or at the 0.7 s cap for figures. Keys and General
  Accounting's dialogs follow their screen through `screenContext.js`.

**Tech Stack:** React 18.3, react-router-dom 6.30 (`BrowserRouter` + `<Routes location>`), Vite 6, Tailwind. Tests run with `node --test`
in `server/src`: pure modules are imported by relative path, components are pinned as text, as this repo does throughout. Proof is in
the local preview's browser.

**Spec:** `docs/superpowers/specs/2026-11-24-ga-module-nav-design.md`, approved by Anik on 24 Nov ("Approve it").

## Global Constraints

- **No `git commit`, `git push`, deploy or migration** (CLAUDE.md). Every "commit" step below is skipped. Completion is recorded in the
  ledger.
- **No new dependency.** React 18.3, react-router-dom 6.30, Vite 6, Tailwind.
- **The ERP's client baseline:** no `Object.hasOwn`, no `.at(`. Add every new client file to the baseline list in
  `server/src/ga-shell.test.js` ("every client file of the shell keeps the ERP's browser baseline").
- **`GroupedTabs` is shared with live modules** (Masters, HR, Costing, Fluence). Nothing there changes but the sliding highlight:
  layout, captions, widths, badges, edge fades and the scroll-into-view nudge stay.
- **`client/index.html` is not changed.** It reloads the page when code fails to load. Code loads in the background only when the
  module opens.
- **The look.**
  - Light theme only.
  - The active treatment stays the solid systemBlue pill (`GT_ACTIVE`'s gradient and shadow).
  - Text never arrives line by line; a page appears as one unit.
- **Pins:** existing pins are updated to the new rules, not deleted.
- **Values (spec §3, §8):**
  - row ≈ 40 px;
  - pill slide 250 ms on the app's `ease-apple` curve, `cubic-bezier(0.32, 0.72, 0, 1)`;
  - quiet period 80 ms;
  - cap 700 ms, for figures only, never for code;
  - progress line after 120 ms;
  - appear ≤ 200 ms;
  - row `Gateway · Overview · Vouchers · Receivables · Payables · Banking · Reports`;
  - More `Compliance · Assets · Planning · Inbox · Integrations · Migration · My work · Setup`.
- **Invented data only** in tests (public repository).

## Review Focus

1. **A request that fails or hangs during a switch.** A failure counts as settled. A hang is cut by the 0.7 s cap, after which the
   page shows its own loading or error state. *Pinned by* Task 4's failure test and Task 5's `gaSwitchReady` cap cases.
2. **Input during a hold** (a second click, Esc, F8).
   - The latest click wins.
   - Esc back to the screen on show cancels the switch.
   - F8 opens voucher entry over the screen on show.

   *Pinned by* Task 5's reducer cases.
3. **A screen that redirects as it mounts** (`VoucherOpen`'s `<Navigate>`, the Gateway's `?voucher=` redirect) **or rewrites its own
   address** (Reports filling `?from&to`). The switch follows to the final screen, with no loop and no early swap. *Pinned by* Task
   5's redirect cases.
4. **The page on show lives in More while the window is narrow** (an overflowed main tab is active). More shows its name and carries
   the highlight. *Pinned by* Task 1's `gaNavMoreLabel` cases, and checked at 1024 px in Task 3.
5. **A book switch during a switch.** Everything is redrawn for the new book, and nothing prepared for the old book swaps in.
   *Pinned by* Task 7's `<GaScreens key={book.id}` pin, and checked in Task 10.

## Rulings made while planning (against the spec, recorded here, not hidden)

- **P1. No `aria-hidden` on a screen being prepared** (spec §8.3 asked for it).
  - Why: Chrome refuses `aria-hidden` on a container whose descendant takes focus and logs a warning, and §8.3 also requires the
    prepared screen to take the cursor (type-ahead).
  - What hides it: `opacity: 0` and `pointer-events: none`, for at most 0.7 s.
  - Cost if wrong: a screen reader may briefly hear both pages.
- **P2. The swap's appear is an opacity fade only** (`animate-fadeIn`, 180 ms), with no rise.
  - Why: a transform on the page container repositions its `position: fixed` children (the key bar) for the animation's length.
  - Cost if wrong: a slightly flatter entrance than "a fade with a slight rise".
- **P3. Switches from voucher entry reached directly** (a reload, an outside link) **replace it at once, with no hold.** Holding
  would leave its dialog on screen for up to 0.7 s after Esc. Cost if wrong: none visible; that screen has no page under it.

## Verification tools (used by Tasks 2, 3, 7, 9, 10)

**Preview.** Use `preview_start` with `general-accounting-api` (:4941), then `general-accounting-client` (:5941). Sign in without a
password:
- read `md.token` from `$TMPDIR/ci-erp-ga-dev/tokens.json`, a local test token;
- in the page, `localStorage.setItem('ci_token', token)`;
- fetch `/api/auth/me` with that bearer and store its user as `ci_user`;
- open `http://localhost:5941/general-accounting`.

Set the viewport to 1440 × 900 (and 1024 × 768 where asked), and reset it to desktop when done.

**The recorder** (paste once per page load through the browser tool's JavaScript):

```js
(function () {
  const rec = window.__gaRec = { log: [], t0: 0 };
  const log = (kind, data) => rec.log.push({ t: Math.round(performance.now() - rec.t0), kind, ...data });
  rec.mark = label => { rec.log = []; rec.t0 = performance.now(); log('mark', { label }); };
  new PerformanceObserver(list => list.getEntries().forEach(e => log('shift', { v: +e.value.toFixed(4),
    src: (e.sources || []).slice(0, 3).map(s => (s.node ? s.node.tagName + '.' + String(s.node.className || '').slice(0, 40) : '?')) }))).observe({ type: 'layout-shift' });
  new MutationObserver(() => {
    const loading = [...document.querySelectorAll('main div, main p')].some(d => d.childElementCount === 0 && /^Loading…$/.test(d.textContent));
    const bar = document.querySelector('nav[aria-label="General Accounting"]');
    const first = bar && bar.nextElementSibling;
    const sig = `${loading ? 'LOADING' : '-'}|bar ${bar ? Math.round(bar.getBoundingClientRect().top) + '/' + Math.round(bar.getBoundingClientRect().height) : 'none'}|${location.pathname}`;
    if (sig !== rec.sig) { rec.sig = sig; log('dom', { sig }); }
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
  return 'recording';
})()
```

To use it:
1. Call `__gaRec.mark('to X')`.
2. Click.
3. Wait 2 s.
4. Read `JSON.stringify(__gaRec.log)`.

**Pass** means:
- no `LOADING` entry after the mark;
- the summed `shift` values ≤ 0.01;
- the bar's top and height the same on every screen.

**Slowing the API, to hold a switch open long enough to test it.** The local preview has no content-security policy, so a script
added to the page runs in the page itself, not in the browser tool's isolated world. Pass `0` to undo it, or reload.

```js
(function (ms) {
  const s = document.createElement('script');
  s.textContent = `(() => { if (window.__gaSlow) { window.__gaSlow.ms = ${ms}; return; } const real = window.fetch; window.__gaSlow = { ms: ${ms} };
    window.fetch = (input, init) => { const url = String((input && input.url) || input); const p = real(input, init);
      return url.includes('/api/general-accounting') && window.__gaSlow.ms ? p.then(r => new Promise(res => setTimeout(() => res(r), window.__gaSlow.ms))) : p; }; })();`;
  document.head.appendChild(s); s.remove();
  return `General Accounting's requests slowed by ${ms} ms`;
})(600)
```

---

### Task 1: The bar's two lists and the split by width

**Files:**
- Modify: `client/src/lib/general-accounting/nav.js`. Add the lists and two pure functions. Keep `GA_NAV_GROUPS` until Task 3.
- Create: `server/src/ga-nav-bar.test.js`.
- Modify: `server/src/ga-foundation.test.js`, the test "the in-module bar…", which pins `GA_NAV`'s labels.

**Interfaces:**
- Produces (all exported from `nav.js`):
  - `GA_NAV_MAIN`: 7 frozen `{ key, label, path }`.
  - `GA_NAV_MORE`: 8 frozen `{ key, label, path }`.
  - `GA_NAV = [...GA_NAV_MAIN, ...GA_NAV_MORE]`.
  - `gaNavSplit({ keys, widths, railWidth, moreWidth, gap = 4 }) -> { shown: string[], overflow: string[] }`.
  - `gaNavMoreLabel(activeKey, overflow) -> string`.
- `gaNavKey` and `gaNavPath` are unchanged in behaviour.

- [ ] **Step 1: Write the failing tests** in `server/src/ga-nav-bar.test.js`

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { GA_NAV, GA_NAV_MAIN, GA_NAV_MORE, gaNavKey, gaNavMoreLabel, gaNavPath, gaNavSplit, gaRouteOf } from '../../client/src/lib/general-accounting/nav.js';

const client = rel => readFileSync(new URL(`../../client/src/${rel}`, import.meta.url), 'utf8');
const noComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

test('the slim row: seven tabs, then More with the other eight, every one a route of the shell', () => {
  assert.deepEqual(GA_NAV_MAIN.map(i => i.label), ['Gateway', 'Overview', 'Vouchers', 'Receivables', 'Payables', 'Banking', 'Reports']);
  assert.deepEqual(GA_NAV_MORE.map(i => i.label), ['Compliance', 'Assets', 'Planning', 'Inbox', 'Integrations', 'Migration', 'My work', 'Setup']);
  assert.deepEqual(GA_NAV.map(i => i.key), [...GA_NAV_MAIN, ...GA_NAV_MORE].map(i => i.key));
  for (const item of GA_NAV) assert.ok(gaRouteOf(gaNavPath(item.key)), item.label);
  assert.equal(gaNavKey('/general-accounting/compliance/gst'), 'compliance');
});

const KEYS = GA_NAV_MAIN.map(i => i.key);
const WIDTHS = { gateway: 100, overview: 100, vouchers: 100, receivables: 110, payables: 100, banking: 100, reports: 100 };

test('gaNavSplit: the tabs that fit stay on the row, in order, with room kept for More', () => {
  assert.deepEqual(gaNavSplit({ keys: KEYS, widths: WIDTHS, railWidth: 900, moreWidth: 90, gap: 4 }), { shown: KEYS, overflow: [] });
  assert.deepEqual(gaNavSplit({ keys: KEYS, widths: WIDTHS, railWidth: 700, moreWidth: 90, gap: 4 }),
    { shown: KEYS.slice(0, 5), overflow: ['banking', 'reports'] });
  assert.deepEqual(gaNavSplit({ keys: KEYS, widths: { ...WIDTHS, reports: 10 }, railWidth: 700, moreWidth: 90, gap: 4 }),
    { shown: KEYS.slice(0, 5), overflow: ['banking', 'reports'] }, 'order is kept: a later narrow tab never jumps the queue');
  assert.deepEqual(gaNavSplit({ keys: KEYS, widths: WIDTHS, railWidth: 150, moreWidth: 90, gap: 4 }), { shown: [], overflow: KEYS });
});

test('gaNavSplit: a rail not laid out yet (width 0) keeps every tab on the row', () => {
  assert.deepEqual(gaNavSplit({ keys: KEYS, widths: WIDTHS, railWidth: 0, moreWidth: 90, gap: 4 }), { shown: KEYS, overflow: [] });
});

test('gaNavMoreLabel: More, or the name of the page on show when it lives in More', () => {
  assert.equal(gaNavMoreLabel('vouchers', []), 'More');
  assert.equal(gaNavMoreLabel(null, []), 'More');
  assert.equal(gaNavMoreLabel('compliance', []), 'Compliance');
  assert.equal(gaNavMoreLabel('my-work', []), 'My work');
  assert.equal(gaNavMoreLabel('banking', ['banking', 'reports']), 'Banking');
  assert.equal(gaNavMoreLabel('vouchers', ['banking', 'reports']), 'More');
});
```

- [ ] **Step 2: Run, and see it fail**

  Run: `cd server && node --test src/ga-nav-bar.test.js`

  Expected: FAIL, with a SyntaxError because the export `GA_NAV_MAIN` is not found.

- [ ] **Step 3: Implement in `nav.js`.**
  - The two lists use today's keys and paths.
  - `GA_NAV` is their concatenation.
  - **`gaNavSplit`.**
    - A tab `k` stays on the row when the following holds; once one tab fails, it and every later tab overflow:

      ```
      usedBefore + widths[k] + gap + moreWidth <= railWidth
      ```

    - `usedBefore` counts every earlier shown tab's width plus `gap`.
    - A `railWidth` that is not > 0 shows every tab.
  - **`gaNavMoreLabel`** returns the label of `activeKey` when that key is in `overflow` or in `GA_NAV_MORE`, and `'More'`
    otherwise.
  - **Update the foundation test.** Its expected `GA_NAV` label order becomes `GA_NAV_MAIN` followed by `GA_NAV_MORE`.

- [ ] **Step 4: Run, and see it pass**

  Run: `cd server && node --test src/ga-nav-bar.test.js src/ga-foundation.test.js`

  Expected: PASS, all tests.

- [ ] **Step 5: No commit** (project rule). Record the task with task-done.

---

### Task 2: The sliding highlight, shared, in `GroupedTabs`

**Files:**
- Create: `client/src/lib/slidingPill.js` (pure).
- Modify: `client/src/components/ui.jsx`:
  - `GroupedTabs`;
  - export `useSlidingPill`, `SlidingPill` and `GT_IDLE`.
- Create: `server/src/ui-sliding-pill.test.js`.

**Interfaces:**
- Produces from `slidingPill.js`:
  - `PILL_MS = 250`;
  - `PILL_EASE = 'cubic-bezier(0.32, 0.72, 0, 1)'`;
  - `slidingPillStyle(box, { animate }) -> style`.
- Produces from `ui.jsx`:
  - `useSlidingPill(railRef, active, extra = '') -> { activeRef, style }`;
  - `SlidingPill({ style })`;
  - `export const GT_IDLE`.

- [ ] **Step 1: Write the failing tests** in `server/src/ui-sliding-pill.test.js`

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PILL_EASE, PILL_MS, slidingPillStyle } from '../../client/src/lib/slidingPill.js';

const ui = readFileSync(new URL('../../client/src/components/ui.jsx', import.meta.url), 'utf8');

test('slidingPillStyle: placed under the active tab, moving only after its first placement', () => {
  const box = { left: 120, top: 4, width: 96, height: 32 };
  assert.equal(PILL_MS, 250);
  assert.equal(PILL_EASE, 'cubic-bezier(0.32, 0.72, 0, 1)');
  assert.deepEqual(slidingPillStyle(box, { animate: false }),
    { transform: 'translate3d(120px, 4px, 0)', width: '96px', height: '32px', opacity: 1, transition: 'none' });
  assert.equal(slidingPillStyle(box, { animate: true }).transition,
    `transform ${PILL_MS}ms ${PILL_EASE}, width ${PILL_MS}ms ${PILL_EASE}, height ${PILL_MS}ms ${PILL_EASE}`);
  assert.deepEqual(slidingPillStyle(null, { animate: true }), { opacity: 0, transition: 'none' });
});

test('GroupedTabs draws one moving pill in its rail and no longer paints the active button', () => {
  const start = ui.indexOf('export function GroupedTabs(');
  const body = ui.slice(start, ui.indexOf('\nexport function', start + 1));
  assert.match(body, /const pill = useSlidingPill\(railRef, active\);/);
  assert.match(body, /<SlidingPill style=\{pill\.style\} \/>/);
  assert.match(body, /ref=\{railRef\}[^>]*className=\{`relative /, 'the rail is the pill\'s frame');
  assert.ok(!/\? GT_ACTIVE : GT_IDLE/.test(body), 'the active button is not painted itself');
  assert.match(body, /maskImage: EDGE_FADE\(edge\)/, 'the edge fade stays');
  assert.match(body, /rail\.scrollLeft \+= p\.left - r\.left - \(r\.width - p\.width\) \/ 2;/, 'the scroll-into-view nudge stays');
  assert.match(ui, /export function useSlidingPill\(railRef, active, extra = ''\)/);
  assert.match(ui, /export function SlidingPill\(\{ style \}\)/);
  assert.match(ui, /export const GT_IDLE =/);
});
```

- [ ] **Step 2: Run, and see it fail**

  Run: `cd server && node --test src/ui-sliding-pill.test.js`

  Expected: FAIL. `slidingPill.js` does not exist.

- [ ] **Step 3: Implement.**
  - **`slidingPillStyle(box, { animate })`**:
    - with no box, returns `{ opacity: 0, transition: 'none' }`;
    - otherwise returns `transform: translate3d(left, top, 0)`, `width`, `height`, `opacity: 1` and the transition shown in the test
      (or `'none'` when `!animate`).
  - **`useSlidingPill(railRef, active, extra)`** measures `activeRef.current`'s `offsetLeft`, `offsetTop`, `offsetWidth` and
    `offsetHeight`, all relative to the rail, which must be `position: relative`.
    - It measures in a `useLayoutEffect` on `[active, extra, version]`.
    - It bumps `version` from a `ResizeObserver` on the rail and once on `document.fonts.ready`.
    - `animate` is false until the first box is placed, and true afterwards.
  - **`SlidingPill({ style })`** renders an `aria-hidden` span: `pointer-events-none absolute left-0 top-0 z-0 rounded-full`, with
    `GT_ACTIVE`'s classes.
  - **In `GroupedTabs`:**
    - add `relative` to the rail;
    - draw `<SlidingPill style={pill.style} />` as its first child;
    - buttons get `relative z-[1]`. The active one gets `text-white` instead of `GT_ACTIVE`; the others keep `GT_IDLE`;
    - the existing `activeRef` becomes `pill.activeRef`, so the nudge keeps working;
    - the active badge style stays.

- [ ] **Step 4: Run, and see it pass**

  Run: `cd server && node --test src/ui-sliding-pill.test.js src/ga-tb-ui.test.js`

  Expected: PASS.

- [ ] **Step 5: Check in the browser** (preview, 1440 × 900; Masters, then General Accounting's Reports).
  1. Click from the first tab to the third.
  2. Sample the pill's computed `transform` at 0, 100, 200 and 300 ms.

  Expected:
  - three different values;
  - the last value under the third tab (its `offsetLeft`);
  - the layout of the bar's groups unchanged against a before-screenshot.

- [ ] **Step 6: No commit.** Record the task with task-done.

---

### Task 3: The slim bar, on every screen

**Files:**
- Rewrite: `client/src/components/general-accounting/GaNav.jsx`.
- Modify: `client/src/lib/general-accounting/nav.js`. Remove `GA_NAV_GROUPS`.
- Modify: `client/src/pages/general-accounting/GeneralAccounting.jsx`. Draw `<GaNav />` always and drop `onGateway`.
- Modify: `server/src/ga-foundation.test.js`:
  - rewrite "GaNav: the shared GroupedTabs…" to the new rules: react-router, `aria-label="General Accounting"`, `no-print`, drawn
    between BookSwitch and the pages; the Home-redirect pins stay;
  - drop the `GA_NAV_GROUPS` line from "the in-module bar…".
- Modify: `server/src/ga-shell.test.js`. In the order pin, `'{!onGateway && <GaNav />}'` becomes `'<GaNav'`.
- Test: `server/src/ga-nav-bar.test.js`. Add the GaNav pins.

**Interfaces:**
- Consumes:
  - `GA_NAV_MAIN`, `GA_NAV_MORE`, `gaNavSplit`, `gaNavMoreLabel`, `gaNavKey`, `gaNavPath` (Task 1);
  - `useSlidingPill`, `SlidingPill`, `GT_IDLE` (Task 2).
- Produces: `GaNav({ path })`. `path` is optional and is the pathname the bar lights. It defaults to the router's location; Task 7
  passes the screens' bar path.

- [ ] **Step 1: Write the failing pins** in `ga-nav-bar.test.js`

```js
test('GaNav: one slim row of seven, More with the rest, the shared sliding pill, hidden on paper', () => {
  const nav = noComments(client('components/general-accounting/GaNav.jsx'));
  for (const name of ['GA_NAV_MAIN', 'GA_NAV_MORE', 'gaNavSplit(', 'gaNavMoreLabel(', 'useSlidingPill(', '<SlidingPill ']) assert.ok(nav.includes(name), name);
  assert.match(nav, /<nav aria-label="General Accounting" className="no-print/);
  assert.match(nav, /aria-haspopup="menu"/);
  assert.match(nav, /role="menu"/);
  assert.match(nav, /data-ci-overlay/);
  assert.match(nav, /export default function GaNav\(\{ path \}\)/);
  assert.match(nav, /if \(to && to !== current\) navigate\(to\);/, 'a press on the page on show goes nowhere');
  assert.ok(!/GroupedTabs|GA_NAV_GROUPS/.test(nav));
});

test('the bar is drawn on every screen, the Gateway included', async () => {
  const shell = noComments(client('pages/general-accounting/GeneralAccounting.jsx'));
  assert.ok(!/onGateway/.test(shell), 'no screen goes without the bar');
  const nav = await import('../../client/src/lib/general-accounting/nav.js');
  assert.equal(nav.GA_NAV_GROUPS, undefined, 'the captioned groups are gone');
});
```

- [ ] **Step 2: Run, and see it fail**

  Run: `cd server && node --test src/ga-nav-bar.test.js`

  Expected: FAIL on the GaNav pins and on `onGateway`.

- [ ] **Step 3: Implement `GaNav`** (spec §8.1, §8.2).
  - **The rail.** GroupedTabs' trough classes on one row: `relative flex items-center gap-1 … p-1`, about 40 px tall.
  - **Tabs.**
    - Buttons: `relative z-[1] whitespace-nowrap rounded-full px-3 py-1.5 text-[13px] font-semibold transition-colors duration-200`.
    - The active one is `text-white`, the others `GT_IDLE`.
    - The active one carries `aria-current="page"`.
  - **More.**
    - A button with `aria-haspopup="menu"` and `aria-expanded`.
    - Its label is `gaNavMoreLabel(active, overflow)` plus lucide's `ChevronDown`.
    - It carries the pill when the active key is in `overflow` or in `GA_NAV_MORE`.
  - **Measuring.**
    - A hidden copy row (`aria-hidden`, `invisible`, `absolute`, `pointer-events-none`) holds every main tab, and every possible
      More label (`More` and the 15 labels), in the tabs' classes.
    - From it: `widths` and `moreWidth`, the widest More label.
    - The rail's usable width is `clientWidth` minus its padding.
    - `gaNavSplit` runs with `gap: 4`, re-run by a `ResizeObserver` on the rail and on `document.fonts.ready`.
  - **The pill.** `useSlidingPill(railRef, pillKey, shown.join(','))`, where `pillKey` is the active key, or `'more'` when More
    carries it.
  - **A press.**
    - `const current = (path ?? pathname).replace(/\/+$/, '')`.
    - A tab does `const to = gaNavPath(key); if (to && to !== current) navigate(to);`.
  - **More's menu.**
    - A portal to `<body>`: `fixed`, `data-ci-overlay`, `role="menu"`, the glass panel of `ActionMenu`.
    - It is placed at `top: rect.bottom + 6` and `right: max(8, innerWidth − rect.right)`.
    - It lists the overflow tabs, then `GA_NAV_MORE`. Each item is `role="menuitem"`; the active one has `aria-current="page"` and a
      `Check` icon.
    - **Opening:** a click, or ArrowDown on the More button.
    - **Keys:** through `useGaHotkeys` while the menu is open, with scope `'More menu'` and bindings ArrowDown, ArrowUp (wrapping),
      Home, End, Enter (pick) and Escape (close, focus back to More).
    - **Focus:** on opening it goes to the active item, else the first.
    - **Closing:** on a pick, a mousedown outside, a window resize, or a scroll.
  - **`GeneralAccounting.jsx`:** `<GaNav />` sits where `{!onGateway && <GaNav />}` was; delete `onGateway`.
  - **`nav.js`:** delete `GA_NAV_GROUPS`.
  - **Update** the foundation and shell pins named under Files.

- [ ] **Step 4: Run, and see it pass**

  Run: `cd server && node --test src/ga-nav-bar.test.js src/ga-foundation.test.js src/ga-shell.test.js`

  Expected: PASS.

- [ ] **Step 5: Check in the browser** (recorder).
  - **At 1440 × 900:**
    - the bar is one row, ≤ 44 px tall;
    - the seven tabs and More are visible, and the rail's `scrollWidth ≤ clientWidth`;
    - on the Gateway the bar has the same top and height as on Vouchers, and the page's first element under the bar starts at the
      same top on both (within 2 px).
  - **At 1024 × 768:**
    - the tabs that don't fit are listed first in More;
    - make Banking active while it is overflowed: More reads "Banking" and carries the pill.
  - **More's keys:** ArrowDown opens, the arrows move, Enter navigates, Esc closes and returns focus to More.
  - **A tab click:** the pill's `transform` changes over about 250 ms.

- [ ] **Step 6: No commit.** Record the task with task-done.

---

### Task 4: Counting requests and code loads

**Files:**
- Create: `client/src/lib/requestWatch.js` (pure).
- Modify: `client/src/api.js`. `request()` and `api.upload` go through `watchRequest`.
- Create: `client/src/lib/general-accounting/codeWatch.js` (pure).
- Create: `client/src/lib/general-accounting/gaLazy.js`: `export const gaLazy = loader => lazy(gaTrackLoad(loader));`.
- Modify: `client/src/pages/general-accounting/Reports.jsx`. Every `lazy(`, including `CONSOLIDATED`'s, becomes `gaLazy(`; drop
  `lazy` from its React import.
- Modify: `client/src/components/general-accounting/shell/VoucherEntry.jsx`. The ARAP map uses `gaLazy`.
- Modify: `client/src/pages/general-accounting/GeneralAccounting.jsx`. `PAGES` and `VoucherEntry` use `gaLazy`.
- Create: `server/src/ga-switch-watch.test.js`.

**Interfaces:**
- Produces from `requestWatch.js`:
  - `watchRequest(run) -> Promise`;
  - `requestMark() -> number`, the last sequence number given out;
  - `requestsPendingAfter(mark) -> number`;
  - `onRequestActivity(fn) -> unsubscribe`, where `fn({ kind: 'start' | 'settle', seq })`.
- Produces from `codeWatch.js`:
  - `gaTrackLoad(loader) -> () => Promise`;
  - `gaCodeLoading() -> number`;
  - `onGaCodeChange(fn) -> unsubscribe`, where `fn(count)`.
- Produces from `gaLazy.js`: `gaLazy(loader)`.

- [ ] **Step 1: Write the failing tests** in `server/src/ga-switch-watch.test.js`

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { onRequestActivity, requestMark, requestsPendingAfter, watchRequest } from '../../client/src/lib/requestWatch.js';
import { gaCodeLoading, gaTrackLoad, onGaCodeChange } from '../../client/src/lib/general-accounting/codeWatch.js';

const client = rel => readFileSync(new URL(`../../client/src/${rel}`, import.meta.url), 'utf8');
const noComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

test('watchRequest counts a request from its start to its end, a failed one too', async () => {
  const mark = requestMark();
  const seen = [];
  const stop = onRequestActivity(e => seen.push(e.kind));
  let finish;
  const a = watchRequest(() => new Promise(r => { finish = r; }));
  const b = watchRequest(() => Promise.reject(new Error('refused')));
  assert.equal(requestsPendingAfter(mark), 2);
  await assert.rejects(b, /refused/);
  assert.equal(requestsPendingAfter(mark), 1, 'a failed request counts as settled');
  finish('ok');
  assert.equal(await a, 'ok');
  assert.equal(requestsPendingAfter(mark), 0);
  stop();
  await watchRequest(() => Promise.resolve(1));
  assert.deepEqual(seen, ['start', 'start', 'settle', 'settle']);
});

test('a request started before the mark is not waited for; one that throws at once still settles', async () => {
  let finish;
  const early = watchRequest(() => new Promise(r => { finish = r; }));
  const mark = requestMark();
  assert.equal(requestsPendingAfter(mark), 0);
  await assert.rejects(watchRequest(() => { throw new Error('at once'); }), /at once/);
  assert.equal(requestsPendingAfter(mark), 0);
  finish(1);
  await early;
});

test('gaTrackLoad counts a code load while it is on its way, a failed one too', async () => {
  const changes = [];
  const stop = onGaCodeChange(n => changes.push(n));
  let done;
  const p = gaTrackLoad(() => new Promise(r => { done = r; }))();
  assert.equal(gaCodeLoading(), 1);
  done({ default: 'Page' });
  assert.deepEqual(await p, { default: 'Page' });
  assert.equal(gaCodeLoading(), 0);
  await assert.rejects(gaTrackLoad(() => Promise.reject(new Error('404')))(), /404/);
  assert.equal(gaCodeLoading(), 0);
  stop();
  assert.deepEqual(changes, [1, 0, 1, 0]);
});

test('api.js watches every request and upload; GA loads its pages and their parts through gaLazy', () => {
  const api = noComments(client('api.js'));
  assert.match(api, /import \{ watchRequest \} from '\.\/lib\/requestWatch\.js';/);
  assert.match(api, /return watchRequest\(\(\) => joinIdentical\(/);
  assert.match(api, /upload\(url, file, extra = \{\}\) \{\s*return watchRequest\(\(\) => tracked\(true,/);
  for (const f of ['pages/general-accounting/Reports.jsx', 'components/general-accounting/shell/VoucherEntry.jsx', 'pages/general-accounting/GeneralAccounting.jsx']) {
    const src = noComments(client(f));
    assert.match(src, /gaLazy\(/, f);
    assert.ok(!/\blazy\(/.test(src), `${f} loads through gaLazy only`);
  }
});
```

- [ ] **Step 2: Run, and see it fail**

  Run: `cd server && node --test src/ga-switch-watch.test.js`

  Expected: FAIL. The modules do not exist.

- [ ] **Step 3: Implement.**
  - **`requestWatch.js`.**
    - Keep a sequence counter and a set of pending sequence numbers.
    - `watchRequest` is `async`:
      1. it takes `id = ++seq`, adds it and emits `start`;
      2. it awaits `run()`;
      3. in `finally`, it deletes the id and emits `settle`.
    - A listener that throws must not break a request.
  - **`codeWatch.js`.** `gaTrackLoad(loader)`:
    - returns a function that increments the count, emits, and runs `Promise.resolve(loader())` (a synchronous throw becomes a
      rejection);
    - its `.finally` decrements the count and emits.
  - **`api.js`.**
    - `request()` returns `watchRequest(() => joinIdentical(writesOnTheWire, …, () => tracked(…)))`.
    - `upload` returns `watchRequest(() => tracked(true, async () => …))`.
    - The write counting (`inFlight.js`) is unchanged.
  - **The three client files** switch to `gaLazy`.
  - **`ga-shell.test.js`.** Add the new client files to its baseline list.

- [ ] **Step 4: Run, and see it pass**

  Run: `cd server && node --test src/ga-switch-watch.test.js src/ga-shell.test.js src/ga-tb-ui.test.js`

  Expected: PASS. If `ga-tb-ui.test.js` pins Reports' `lazy(` lines, update those pins to `gaLazy(`.

- [ ] **Step 5: No commit.** Record the task with task-done.

---

### Task 5: The screen rules (pure)

**Files:**
- Create: `client/src/lib/general-accounting/screens.js`. It imports only `gaRouteOf` from `./nav.js`.
- Create: `server/src/ga-screens.test.js`.

**Interfaces.** Produces:
- **Constants:**
  - roles `GA_SCREEN_SHOWN = 'shown'`, `GA_SCREEN_INCOMING = 'incoming'`, `GA_SCREEN_UNDER = 'under'` and `GA_SCREEN_OVER = 'over'`;
  - timings `GA_SWITCH_QUIET_MS = 80`, `GA_SWITCH_CAP_MS = 700` and `GA_SWITCH_LINE_MS = 120`.
- **Screen identity:**
  - `gaScreenOf(pathname) -> string` is the `GA_ROUTES` entry's `path`, or `'*'` for none;
  - `gaSameScreen(a, b) -> boolean`;
  - `gaIsOverScreen(pathname) -> boolean`, true for `'vouchers/new/:type'`.
- **The list.** An item is `{ id, location: { pathname, search, key }, role, startedAt?, mark?, fade? }`.
  - `gaScreensAfter(list, location, { id, now, mark }) -> list`;
  - `gaScreensSwapped(list) -> list`;
  - `gaBarPath(list) -> string | null`.
- **Readiness:** `gaSwitchReady({ codeReady, codeLoading, pending, startedAt, lastActivityAt, now, quietMs?, capMs? }) -> boolean`.
- **Roles:**
  - `gaScreenKeysLive(role) -> boolean`, false for incoming and under;
  - `gaScreenShowsDialogs(role) -> boolean`, false for incoming.

**The rules `gaScreensAfter` follows, in order.** Every list it returns has no `fade`.

1. **An empty list** gives `[{ id, location, role: shown }]`.
2. **An incoming exists.**
   - If the new location is the same screen as the incoming, update the incoming's location and keep its `id`, `startedAt` and
     `mark`.
   - Otherwise drop the incoming and go on.
3. **An over exists.**
   - Same screen as the over: update the over's location.
   - Same screen as the under: drop the over, and the under becomes shown with the new location.
   - Otherwise drop the over, the under becomes shown, and go on.
4. **Same screen as the shown:** update the shown's location.
5. **The new location is an over screen:** the shown becomes under; add `{ id, location, role: over }`.
6. **The shown is itself an over screen** (voucher entry reached directly; ruling P3): return `[{ id, location, role: shown }]`.
7. **Otherwise** add `{ id, location, role: incoming, startedAt: now, mark }`.

**The other functions:**
- `gaScreensSwapped` returns `[{ id, location, role: shown, fade: true }]` from the incoming, or the list unchanged when there is no
  incoming.
- `gaBarPath` gives the under's pathname when there is an over, else the incoming's, else the shown's, else `null`.
- **`gaSwitchReady`:**
  - false unless `codeReady && codeLoading === 0`;
  - true once `now − startedAt ≥ capMs`;
  - otherwise `pending === 0 && now − lastActivityAt ≥ quietMs`.

- [ ] **Step 1: Write the failing tests** in `server/src/ga-screens.test.js`

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { GA_SWITCH_CAP_MS, GA_SWITCH_LINE_MS, GA_SWITCH_QUIET_MS, gaBarPath, gaIsOverScreen, gaSameScreen, gaScreenKeysLive, gaScreenOf,
  gaScreenShowsDialogs, gaScreensAfter, gaScreensSwapped, gaSwitchReady } from '../../client/src/lib/general-accounting/screens.js';

const client = rel => readFileSync(new URL(`../../client/src/${rel}`, import.meta.url), 'utf8');
const noComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const GA = p => `/general-accounting${p}`;
const at = (pathname, key = pathname, search = '') => ({ pathname: GA(pathname), search, key });
const roles = list => list.map(s => `${s.role}:${s.location.pathname.replace('/general-accounting', '')}${s.location.search}`);
const step = (list, loc, id, now = id * 10, mark = id) => gaScreensAfter(list, loc, { id, now, mark });

test('a screen is the GA_ROUTES entry its path falls on; voucher entry is the one drawn over a page', () => {
  assert.equal(gaScreenOf(GA('')), '');
  assert.equal(gaScreenOf(GA('/receivables/aging')), 'receivables/*');
  assert.equal(gaScreenOf(GA('/nowhere')), '*');
  assert.ok(gaSameScreen(GA('/reports/ledger'), GA('/reports/trial-balance')));
  assert.ok(!gaSameScreen(GA('/vouchers'), GA('/vouchers/12')));
  assert.ok(gaIsOverScreen(GA('/vouchers/new/sales')));
  assert.ok(!gaIsOverScreen(GA('/vouchers')));
  assert.deepEqual([GA_SWITCH_QUIET_MS, GA_SWITCH_CAP_MS, GA_SWITCH_LINE_MS], [80, 700, 120]);
});

test('the first screen shows at once; a move within a screen re-renders it in place', () => {
  let list = step([], at('/receivables'), 1);
  assert.deepEqual(roles(list), ['shown:/receivables']);
  list = step(list, at('/receivables/aging'), 2);
  assert.deepEqual(roles(list), ['shown:/receivables/aging']);
  assert.equal(list[0].id, 1);
});

test('another screen is prepared under the one on show; the swap shows it, with the fade once', () => {
  let list = step([], at('/receivables'), 1);
  list = gaScreensAfter(list, at('/payables'), { id: 2, now: 100, mark: 7 });
  assert.deepEqual(roles(list), ['shown:/receivables', 'incoming:/payables']);
  assert.deepEqual([list[1].startedAt, list[1].mark], [100, 7]);
  assert.equal(gaBarPath(list), GA('/payables'), 'the highlight moves at once');
  list = gaScreensSwapped(list);
  assert.deepEqual(roles(list), ['shown:/payables']);
  assert.deepEqual([list[0].id, list[0].fade], [2, true]);
  list = step(list, at('/payables', 'k3', '?tab=bills'), 3);
  assert.equal(list[0].fade, undefined);
});

test('latest click wins; Esc back to the screen on show cancels the switch; F8 opens over the screen on show', () => {
  let list = step([], at('/receivables'), 1);
  list = step(list, at('/payables'), 2);
  list = step(list, at('/banking'), 3);
  assert.deepEqual(roles(list), ['shown:/receivables', 'incoming:/banking']);
  list = step(list, at('/receivables', 'back'), 4);
  assert.deepEqual(roles(list), ['shown:/receivables']);
  assert.equal(list[0].id, 1);
  list = step(list, at('/payables'), 5);
  list = step(list, at('/vouchers/new/sales'), 6);
  assert.deepEqual(roles(list), ['under:/receivables', 'over:/vouchers/new/sales']);
});

test('a screen that rewrites its address or redirects while prepared is followed, not swapped early', () => {
  let list = step([], at('/vouchers'), 1);
  list = gaScreensAfter(list, at('/reports/trial-balance'), { id: 2, now: 10, mark: 1 });
  list = gaScreensAfter(list, at('/reports/trial-balance', 'r2', '?from=2026-04-01&to=2026-11-24'), { id: 3, now: 15, mark: 2 });
  assert.deepEqual(roles(list), ['shown:/vouchers', 'incoming:/reports/trial-balance?from=2026-04-01&to=2026-11-24']);
  assert.deepEqual([list[1].id, list[1].startedAt], [2, 10]);
  list = step([], at('/vouchers'), 1);
  list = step(list, at('/vouchers/12'), 2);
  list = step(list, at('/vouchers', 'v12', '?voucher=12'), 3);
  assert.deepEqual(roles(list), ['shown:/vouchers?voucher=12'], 'the Day Book on show takes the redirect');
});

test('voucher entry opens over the page on show, and Esc returns to that page as it was', () => {
  let list = step([], at('/receivables', 'r1'), 1);
  list = step(list, at('/vouchers/new/sales'), 2);
  assert.deepEqual(roles(list), ['under:/receivables', 'over:/vouchers/new/sales']);
  assert.equal(gaBarPath(list), GA('/receivables'), 'the bar stays on the page underneath');
  list = step(list, at('/vouchers/new/purchase'), 3);
  assert.deepEqual(roles(list), ['under:/receivables', 'over:/vouchers/new/purchase']);
  list = step(list, at('/receivables', 'r1'), 4);
  assert.deepEqual(roles(list), ['shown:/receivables']);
  assert.equal(list[0].id, 1, 'the same page, not drawn again');
});

test('Save from voucher entry switches from the page underneath to the Day Book', () => {
  let list = step([], at('/receivables'), 1);
  list = step(list, at('/vouchers/new/sales'), 2);
  list = step(list, at('/vouchers/31'), 3);
  assert.deepEqual(roles(list), ['shown:/receivables', 'incoming:/vouchers/31']);
  list = step(list, at('/vouchers', 'v31', '?voucher=31'), 4);
  assert.deepEqual(roles(list), ['shown:/receivables', 'incoming:/vouchers?voucher=31']);
});

test('voucher entry reached directly is drawn as today, and leaving it switches at once (ruling P3)', () => {
  let list = step([], at('/vouchers/new/journal'), 1);
  assert.deepEqual(roles(list), ['shown:/vouchers/new/journal']);
  list = step(list, at('/vouchers'), 2);
  assert.deepEqual(roles(list), ['shown:/vouchers']);
  assert.equal(list[0].id, 2);
});

test('gaSwitchReady: the code always, then the figures or the cap', () => {
  const base = { codeReady: true, codeLoading: 0, pending: 0, startedAt: 1000, lastActivityAt: 1000 };
  assert.equal(gaSwitchReady({ ...base, now: 1050 }), false, 'quiet for 50 ms only');
  assert.equal(gaSwitchReady({ ...base, now: 1080 }), true);
  assert.equal(gaSwitchReady({ ...base, pending: 2, lastActivityAt: 1300, now: 1500 }), false, 'figures on their way');
  assert.equal(gaSwitchReady({ ...base, pending: 2, lastActivityAt: 1300, now: 1700 }), true, 'the cap stops the wait for figures');
  assert.equal(gaSwitchReady({ ...base, codeReady: false, now: 5000 }), false, "never before the screen's code");
  assert.equal(gaSwitchReady({ ...base, codeLoading: 1, now: 5000 }), false, "nor before its parts' code");
  assert.equal(gaSwitchReady({ ...base, lastActivityAt: 1290, now: 1360 }), false, 'a request just settled: the quiet period first');
  assert.equal(gaSwitchReady({ ...base, lastActivityAt: 1290, now: 1370 }), true);
});

test('keys live only on a screen on show or drawn over; dialogs wait only while their screen is prepared', () => {
  assert.deepEqual(['shown', 'over', undefined, 'incoming', 'under'].map(gaScreenKeysLive), [true, true, true, false, false]);
  assert.deepEqual(['shown', 'over', 'under', 'incoming'].map(gaScreenShowsDialogs), [true, true, true, false]);
});
```

- [ ] **Step 2: Run, and see it fail**

  Run: `cd server && node --test src/ga-screens.test.js`

  Expected: FAIL. `screens.js` does not exist.

- [ ] **Step 3: Implement `screens.js`** by the rules above. Add it to the shell test's baseline list.

- [ ] **Step 4: Run, and see it pass**

  Run: `cd server && node --test src/ga-screens.test.js src/ga-shell.test.js`

  Expected: PASS.

- [ ] **Step 5: No commit.** Record the task with task-done.

---

### Task 6: Keys and dialogs follow their screen

**Files:**
- Create: `client/src/lib/general-accounting/screenContext.js`.
- Modify: `client/src/lib/general-accounting/hotkeys.js`.
- Modify: `client/src/components/general-accounting/shell/GaDialog.jsx` and `shell/Drawer.jsx`.
- Test: `server/src/ga-screens.test.js`. Add pins.

**Interfaces:**
- Consumes: `gaScreenKeysLive`, `gaScreenShowsDialogs` and `GA_SCREEN_SHOWN` (Task 5).
- Produces from `screenContext.js` (no JSX):
  - `GaScreenContext`, React context, default `null`;
  - `useGaScreen() -> { role, roleRef }`. With no provider it returns `{ role: 'shown', roleRef: { current: 'shown' } }`.

- [ ] **Step 1: Write the failing pins** (append to `ga-screens.test.js`)

```js
test('keys and dialogs follow their screen', () => {
  const hk = noComments(client('lib/general-accounting/hotkeys.js'));
  assert.match(hk, /import \{ GaScreenContext \} from '\.\/screenContext\.js';/);
  assert.match(hk, /const screen = useContext\(GaScreenContext\);/);
  assert.match(hk, /screen: screen \? screen\.roleRef : null/);
  assert.match(hk, /const entryLive = e => !e\.screen \|\| gaScreenKeysLive\(e\.screen\.current\);/);
  assert.equal((hk.match(/if \(!entryLive\(live\[i\]\)\) continue;/g) || []).length, 4, 'all four walks: the press, the sheet, find, the scope');
  for (const f of ['components/general-accounting/shell/GaDialog.jsx', 'components/general-accounting/shell/Drawer.jsx']) {
    const src = noComments(client(f));
    assert.match(src, /const \{ role \} = useGaScreen\(\);/, f);
    assert.match(src, /const shown = open && gaScreenShowsDialogs\(role\);/, f);
    assert.ok(!/if \(!open\)/.test(src), `${f} decides on shown, not open`);
  }
});
```

- [ ] **Step 2: Run, and see it fail**

  Run: `cd server && node --test src/ga-screens.test.js`

  Expected: FAIL on the new pins.

- [ ] **Step 3: Implement.**
  - **`useGaHotkeys`.**
    - It reads `const screen = useContext(GaScreenContext);` unconditionally.
    - Each registration entry carries `screen: screen ? screen.roleRef : null`.
    - Add `const entryLive = …` as pinned.
    - `onKeyDown`, `gaActiveBindings`, `gaFindBinding` and `gaScopeBindings` each skip with `if (!entryLive(live[i])) continue;`.
  - **`GaDialog` and `Drawer`.**
    - Each reads `const { role } = useGaScreen();` and sets `const shown = open && gaScreenShowsDialogs(role);`.
    - Every use of `open` (effects' guards and dependencies, the early return) becomes `shown`.
  - **List the ERP's own dialogs.** Grep General Accounting's screens for `ui.jsx` `Modal` or `ConfirmDialog` drawn open as a screen
    mounts (an initial `open` taken from the URL).
    - Wrap any you find in a small `GaWhenShown` (renders its children unless the role is incoming), in
      `components/general-accounting/shell/GaWhenShown.jsx`.
    - Record "none found" in the ledger if there are none.
  - **Baseline.** Add the new files to the baseline list.

- [ ] **Step 4: Run, and see it pass**

  Run: `cd server && node --test src/ga-screens.test.js src/ga-shell.test.js`

  Expected: PASS. Without a provider every role is shown, so nothing changes yet.

- [ ] **Step 5: No commit.** Record the task with task-done.

---

### Task 7: The screen stack — hold, then swap

**Files:**
- Create: `client/src/components/general-accounting/shell/GaScreens.jsx`.
- Modify: `client/src/pages/general-accounting/GeneralAccounting.jsx`:
  - `routesFor(location)` returns `<Routes location={location}>` with today's routes, built by today's `screenOf` / `Home`;
  - the shell renders `<GaScreens key={book.id} routes={routesFor} />` after `<ModuleHeader />`;
  - `GaNav` moves inside `GaScreens`.
- Modify `server/src/ga-shell.test.js`. Its order pin becomes `…'<ModuleHeader />', '<GaScreens key={book.id} routes={routesFor} />'`.
- Modify `server/src/ga-wiring.test.js`. `<Routes key={book.id}>` becomes `<GaScreens key={book.id}`, with the same reason: a new
  book draws everything afresh.
- Modify `server/src/ga-foundation.test.js`. "GaNav drawn between BookSwitch and the pages" now reads from `GaScreens.jsx`.
- Test: `ga-screens.test.js`. Add the stack pins.

**Interfaces:**
- Consumes:
  - Task 5's rules and constants;
  - `requestMark`, `requestsPendingAfter`, `onRequestActivity`, `gaCodeLoading` and `onGaCodeChange` (Task 4);
  - `GaScreenContext` (Task 6);
  - `GaNav({ path })` (Task 3).
- Produces:
  - `GaScreens({ routes })`, the default export;
  - `routes(location) -> ReactElement`.

- [ ] **Step 1: Write the failing pins** (append)

```js
test('GaScreens: the page on show stays until the next is ready, which is prepared unseen and unclickable', () => {
  const src = noComments(client('components/general-accounting/shell/GaScreens.jsx'));
  for (const name of ['gaScreensAfter(', 'gaScreensSwapped(', 'gaSwitchReady(', 'requestMark()', 'requestsPendingAfter(', 'onRequestActivity(',
    'gaCodeLoading()', 'onGaCodeChange(', '<GaScreenContext.Provider', 'window.scrollTo(0, 0)']) assert.ok(src.includes(name), name);
  assert.match(src, /<GaNav path=\{gaBarPath\(list\)\} \/>/);
  assert.match(src, /'pointer-events-none absolute inset-x-0 top-0 opacity-0'/, 'prepared: unseen, unclickable, over the page on show');
  assert.ok(!/aria-hidden/.test(src), 'ruling P1: a prepared page that takes the cursor must keep it');
  assert.match(src, /role === GA_SCREEN_OVER \? 'hidden'/, "voucher entry's page part is not drawn over a page");
  assert.match(src, /animate-fadeIn/, 'ruling P2: opacity only');
  assert.match(src, /no-print fixed inset-x-0 top-0 z-40 h-\[2px\]/, 'the line runs along the top of the window');
  const shell = noComments(client('pages/general-accounting/GeneralAccounting.jsx'));
  assert.match(shell, /<GaScreens key=\{book\.id\} routes=\{routesFor\} \/>/);
  assert.match(shell, /<Routes location=\{location\}>/);
});
```

- [ ] **Step 2: Run, and see it fail**

  Run: `cd server && node --test src/ga-screens.test.js`

  Expected: FAIL. `GaScreens.jsx` does not exist.

- [ ] **Step 3: Implement `GaScreens`** (spec §8.3).
  - **State.**
    - `const [list, setList] = useState(…)`, updated during render when `location.key` changes, by
      `gaScreensAfter(list, location, { id: nextId(), now: performance.now(), mark: requestMark() })`.
    - Item ids come from a module counter.
  - **Each item** is a `div` keyed by `id`, with this class by role:

    | Role | Class |
    |---|---|
    | shown | `animate-fadeIn` only while `fade` is set |
    | incoming | `'pointer-events-none absolute inset-x-0 top-0 opacity-0'` |
    | under | none |
    | over | `'hidden'` |

  - **Inside each item:**
    - `<GaScreenContext.Provider value={…}>`. The value is memoized per id and role, and its `roleRef` is stable per id, updated in a
      layout effect.
    - `<Suspense fallback={role === GA_SCREEN_SHOWN ? <Loading /> : null}>` holds `{routes(item.location)}` and then
      `<CodeReady onReady={() => markCode(item.id)} />`. `CodeReady`'s effect fires once.
  - **The container** is `relative`.
  - **Readiness** is an effect keyed on the incoming's id.
    - `lastActivityAt` starts at `startedAt` and is updated on every `onRequestActivity` event.
    - The effect re-checks `gaSwitchReady({ codeReady, codeLoading: gaCodeLoading(), pending: requestsPendingAfter(incoming.mark), … })`
      on activity, on `onGaCodeChange`, on `markCode`, and by timeouts at `lastActivityAt + quiet` and `startedAt + cap`.
    - When ready, it calls `setList(gaScreensSwapped)`.
    - It unsubscribes and clears its timers on cleanup.
  - **After a swap** (a layout effect on the shown id with `fade`): `if (window.scrollY > 0) window.scrollTo(0, 0)`.
  - **The line.** `waitingLong` is set by a timeout `GA_SWITCH_LINE_MS` after the incoming's start and cleared on the swap. It
    renders a `div` with `no-print fixed inset-x-0 top-0 z-40 h-[2px]` (above the TopBar's `z-30`).
    - Inside it, a systemBlue bar grows from 0 to 85 % by a CSS width transition over the cap, then fills and fades on the swap.
    - It has no text, so it needs no aria attribute. The file carries no `aria-hidden` at all (ruling P1's pin).
  - **Render order:** `<GaNav path={gaBarPath(list)} />`, the line, then the stack.
  - **`GeneralAccounting.jsx`:**
    - move the route list into `routesFor`;
    - the `GA_ROUTES.map(route => (route.path === ''` pin stays satisfied;
    - remove the old `<Suspense fallback={<Loading />}><Routes key={book.id}>` and its `<GaNav />`;
    - update the three pins named under Files.

- [ ] **Step 4: Run, and see it pass**

  Run: `cd server && node --test src/ga-screens.test.js src/ga-shell.test.js src/ga-wiring.test.js src/ga-foundation.test.js && cd .. && npm run build -w client`

  Expected: PASS and a clean build.

- [ ] **Step 5: Check in the browser** (recorder; 1440 × 900; reload first).
  1. **The circuit:** Vouchers → Receivables → Reports → Gateway → Overview → Compliance (via More) → Setup, then the same circuit
     again.
     - Expected: no `LOADING` after any mark.
     - Expected: the page on show stays until the swap. The `dom` log shows its pathname until one change to the next.
     - Expected: the bar's top and height stay constant.
     - Note any shift entries for Task 9.
  2. **F8 from Receivables (scrolled 400 px).**
     - The sales form opens over Receivables, and the bar stays on Receivables.
     - After Esc, `scrollY` is still 400, and the network log shows no new `/api/general-accounting/` request.
  3. **Type straight after F8.** The text lands in the form's first field.
  4. **Save a draft journal** (Alt+F7 in the demo book, local preview data only). The Day Book opens with the voucher, and the form and
     the detail are never on screen together.
  5. **Shortcut sheet.** Slow the API by 600 ms with the verification tool, start a switch, and open the sheet (F1) during the hold.
     It lists only the shown screen's keys. Undo the slowing afterwards.

- [ ] **Step 6: No commit.** Record the task with task-done.

---

### Task 8: Loading the pages' code ahead, only when the module opens

**Files:**
- Create: `client/src/lib/general-accounting/loadAhead.js` (pure): `gaLoadAhead(loaders) -> number`.
- Create: `client/src/lib/general-accounting/voucherForms.js`:
  `export const GA_VOUCHER_FORM_LOADERS`, keyed `{ Receipt, Payment, SalesInvoice, PurchaseBill, CreditNote, DebitNote }` and built
  from `import.meta.glob('../../components/general-accounting/arap/{Receipt,Payment,SalesInvoice,PurchaseBill,CreditNote,DebitNote}Form.jsx')`.
- Modify: `VoucherEntry.jsx`. Its ARAP map reads `GA_VOUCHER_FORM_LOADERS[t.arap]`; drop its own glob.
- Modify: `GeneralAccounting.jsx`. Load ahead once, after `me` arrives.
- Test: `ga-screens.test.js`. Append.

**Interfaces:**
- Consumes: `PAGE_FILES` (`GeneralAccounting.jsx`'s glob).
- Produces: `gaLoadAhead`, `GA_VOUCHER_FORM_LOADERS`.

- [ ] **Step 1: Write the failing tests** (append)

```js
import { gaLoadAhead } from '../../client/src/lib/general-accounting/loadAhead.js';

test('gaLoadAhead starts every load once, and one that fails or throws stops none of the others', async () => {
  const calls = [];
  const ok = name => () => { calls.push(name); return Promise.resolve({}); };
  const started = gaLoadAhead([ok('a'), () => { calls.push('b'); return Promise.reject(new Error('404')); },
    () => { calls.push('c'); throw new Error('at once'); }, ok('d')]);
  assert.equal(started, 4);
  assert.deepEqual(calls, ['a', 'b', 'c', 'd']);
  await new Promise(r => setTimeout(r, 0));
});

test('the shell loads the pages and the voucher forms ahead once, as the module opens, and nowhere else', () => {
  const shell = noComments(client('pages/general-accounting/GeneralAccounting.jsx'));
  assert.match(shell, /gaLoadAhead\(\[\.\.\.Object\.values\(PAGE_FILES\), \.\.\.Object\.values\(GA_VOUCHER_FORM_LOADERS\)\]\)/);
  assert.equal((shell.match(/gaLoadAhead\(/g) || []).length, 1);
  assert.ok(!/requestIdleCallback/.test(shell), 'never later, in the background');
  const nav = noComments(client('components/general-accounting/GaNav.jsx'));
  assert.ok(!/onMouseEnter|onPointerEnter|gaLoadAhead/.test(nav), 'no loading on hover');
  assert.match(noComments(client('components/general-accounting/shell/VoucherEntry.jsx')), /GA_VOUCHER_FORM_LOADERS\[/);
});
```

Put the `gaLoadAhead` import at the top of the file, with the others.

- [ ] **Step 2: Run, and see it fail**

  Run: `cd server && node --test src/ga-screens.test.js`

  Expected: FAIL. `loadAhead.js` does not exist.

- [ ] **Step 3: Implement.**
  - **`gaLoadAhead`** calls each loader inside `try`, attaches `.catch(() => {})` to what it returns (wrapped in `Promise.resolve`),
    and returns the count called.
    - A rejection still fires Vite's `vite:preloadError`, which `index.html` handles. That is by design, at module open (spec §8.4).
  - **The shell.** A `useEffect` on `[me]`, with a `useRef` guard, calls it once when `me` is first set.

- [ ] **Step 4: Run, and see it pass**

  Run: `cd server && node --test src/ga-screens.test.js src/ga-shell.test.js`

  Expected: PASS, with no unhandled-rejection report.

- [ ] **Step 5: Check in the browser.**
  1. Reload on the Gateway and wait 3 s.
  2. Switch to a page not opened this session, with the network log open.

  Expected: its chunk was fetched at load, not at the click, and the switch shows no `LOADING`.

- [ ] **Step 6: No commit.** Record the task with task-done.

---

### Task 9: The late shifts

**Files:** decided by the causes found. The likely areas:
- `pages/general-accounting/Vouchers.jsx`;
- `components/general-accounting/arap/ArapLists.jsx`;
- `pages/general-accounting/Gateway.jsx`, `shell/AttentionStrip.jsx` and `shell/GatewayCharts.jsx`.

Tests go in the area's existing test file, or in `ga-screens.test.js`.

**Interfaces:** none new.

- [ ] **Step 1: Measure (the RED).**
  - At 1440 × 900, with the recorder, open each of the fifteen bar pages after the stack's swap.
  - List every layout shift > 0.01 within 2 s, with its source element and `dy`/`dh`.

  Expected: at least the two measured on 24 Nov:
  - the Day Book's and Receivables' table heading +20 px at about 1 s;
  - the Gateway's block below the attention strip +56 px at about 0.9 s.

- [ ] **Step 2: Find each cause.** Use superpowers:systematic-debugging: what changes size late and why (a column that appears late,
  a heading that wraps when figures widen a column, a block that loads after the page).

- [ ] **Step 3: Pin each fix before making it.**
  - Write the pin or test that fails today. An example is a reserved `min-height`, or a column kept from the first draw.
  - Run it and see it fail.

- [ ] **Step 4: Fix at the source.** Reserve the space; never hide the late content. Run the pins and see them pass.

- [ ] **Step 5: Re-measure.** Expected: every bar page sums ≤ 0.01 within 2 s after its swap.

- [ ] **Step 6: Run the suite and build.**

  Run: `npm run verify` at the worktree root.

  Expected: exit 0.

- [ ] **Step 7: No commit.** Record the task with task-done.

---

### Task 10: Proof on the preview, for Anik

**Files:** none in the repository. The report goes to `~/Documents/Projects/Colour Imp Production/reports/ga-module-nav-preview-2026-11-24/`.

- [ ] **Step 1: The whole suite.**

  Run: `npm run verify` at the worktree root.

  Expected: exit 0. Record the server test count.

- [ ] **Step 2: The circuit at 1440 × 900 and at 1024 × 768,** once after a reload (first visits) and once again (revisits),
  with the recorder.
  - Expected: no `LOADING` after any mark, summed shifts ≤ 0.01 per switch, and a constant bar top and height.
  - Record a table: switch → time to swap, summed shift, `LOADING` seen yes/no.

- [ ] **Step 3: The Review Focus cases.**
  1. Two quick clicks and an Esc during a held switch (slow the API by 600 ms with the verification tool).
  2. F8 during a held switch.
  3. A bell-style link to `/general-accounting/vouchers/12` while on the Day Book.
  4. Reports opened with no dates.
  5. Banking active at 1024 px.
  6. A book switch (Colour Impressions → Darbi Print Pack) during a held switch.

  Each behaves as Review Focus says.

- [ ] **Step 4: For Anik.**
  - Before and after screenshots of the bar. The before is his 21 Nov screenshot, plus a 1440 px shot from the measurements.
  - A strip of five frames across one switch, at 0, 100, 200, 300 and 500 ms after the click.
  - Masters with its pill mid-slide.

  Save them to the report folder.

- [ ] **Step 5: Reset the viewport to desktop.** Leave the preview servers running.

- [ ] **Step 6: No commit.** Record the task with task-done; the final whole-branch review follows (executing-plans).
