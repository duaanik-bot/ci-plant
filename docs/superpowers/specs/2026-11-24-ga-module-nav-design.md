# General Accounting's module bar: one slim row, smooth switching — design

**Date:** 2026-11-24 · **Status:** APPROVED by Anik on 24 Nov ("Approve it"). A fresh reviewer read it against the code on 24 Nov;
its four questions are settled in §8.3, §8.4 and §11 (9–12). · **Worktree:** `~/.config/superpowers/worktrees/ci-erp/general-accounting`
(branch `feat/general-accounting`, uncommitted; the project forbids commits, pushes and deploys — work stays on disk and runs on the
local preview). **Source:** the parked prompt `docs/superpowers/specs/2026-11-21-ga-module-nav-PARKED-prompt.md` and the screenshot
`~/Documents/Projects/Colour Imp Production/GA-nav-screenshot-2026-11-21.png`.

## 1. Intent

Anik, verbatim (21 Nov): *"i am not linking this as switching from tab to tab is visible and transition doesnt look smooth there, so
simplify this and convert it into something which is smooth and as per industry standards"*.

He pointed at General Accounting's module bar: fifteen pills in five captioned groups (BOOKS · PARTIES & CASH · CONTROL · DATA IN ·
DESK), the active one a solid blue pill. Two complaints: **switching is visible** (the screen jumps) and **the bar is busy**. He wants
it simpler, smooth, and the way good accounting software does it.

On 24 Nov he was shown two looks and picked **A: one slim row**. The other look was B, a side menu in the app's left sidebar. He left
the how to me ("smooth and as per industry standards").

**What success looks like to him.** Anik judges UI by what he sees at a glance (memory `ui-changes-must-be-visible`). Success is:
- a switch from tab to tab that he cannot see happen, apart from the highlight sliding and the new page appearing whole;
- a bar that is visibly one slim row.

## 2. What is there today (measured 24 Nov, local preview, 1440 × 900, demo book)

**The bar.**
- `components/general-accounting/GaNav.jsx` draws the shared `GroupedTabs` (`components/ui.jsx`) from `GA_NAV_GROUPS`
  (`lib/general-accounting/nav.js`).
- It is 71 px tall.
- At 1440 px its content (1,329 px) overflows the 1,134 px column, so Migration, My work and Setup are cut off. The rail scrolls
  sideways behind an edge fade.

**Why switching jumps: four causes, each measured with a layout-shift and DOM recorder in the page.**
1. **The page goes blank the first time it is opened.**
   - Each page is a lazy chunk under one `<Suspense fallback={<Loading />}>` in `pages/general-accounting/GeneralAccounting.jsx`.
   - On a first visit, "Loading…" replaces everything under the bar for 210–640 ms (the dev build; the live site is faster but still
     blanks).
   - The document collapses to the window height (900 px) and then grows back.
2. **The page draws without its figures, then grows.**
   - Every page fetches its data after it mounts. Example: the Day Book on a revisit was drawn at 44 ms and its figures landed at
     150 ms (document 989 → 2,167 px). On the live site, with Vercel and Supabase latency, the gap is longer.
   - Later shifts:
     - The Day Book's and Receivables' table heading row grows by 20 px about 1 s after opening (cumulative layout shift 0.013–0.023).
     - On the Gateway, a block below the attention strip moves down 56 px about 0.9 s after opening (0.066).
3. **The bar is not drawn on the Gateway** (`{!onGateway && <GaNav />}`). Page headings sit at 341 px from the top elsewhere and at
   272 px on the Gateway, so the screen moves about 70 px going to and from the Gateway.
4. **The highlight cannot slide.**
   - The active pill is a gradient painted on the active button (`GT_ACTIVE`). A gradient does not animate, so the highlight jumps
     from button to button.
   - The same is true wherever `GroupedTabs` is used: Masters, HR, Costing, Fluence, and General Accounting's Reports page.

**Other ways into General Accounting's pages, all unchanged by this design:**
- the app's left sidebar, whose General Accounting group has five links;
- the Gateway, Tally's menu;
- the find bar and command palette (Alt+F);
- the keys in `lib/general-accounting/keys.js`.

## 3. Goals

- **G1. One slim row.** The row reads:

  ```
  Gateway   Overview   Vouchers   Receivables   Payables   Banking   Reports   More ▾
  ```

  - More holds, in this order: Compliance, Assets, Planning, Inbox, Integrations, Migration, My work, Setup.
  - There are no group captions.
  - The row is about 40 px tall and keeps today's glass trough and solid systemBlue pill.
- **G2. The bar on every screen.** It is drawn on every General Accounting screen, the Gateway included, in the same place, so
  nothing above the page moves on any switch.
- **G3. The highlight slides** from tab to tab, about 250 ms, with the app's own ease.
- **G4. No blank.** A switch never shows "Loading…" in place of the page.
- **G5. No half-drawn page.** The page being left stays until the next one is ready, meaning its code has loaded and its first
  figures have arrived. The next page then appears complete, in one step.
  - The hold is capped at about 0.7 s. At the cap the page is shown anyway and fills in as it does today.
- **G6. A visible wait.** While a switch waits more than about 120 ms, a thin progress line runs along the top edge of the window,
  as GitHub and YouTube show it. It is visible however far the page is scrolled, including when a switch starts from a key. A fast
  switch shows nothing.
- **G7. Always one row.**
  - Tabs that do not fit the window's width move, from the right, into the top of More's list, so nothing is cut off.
  - When the page on screen lives in More, the More tab takes that page's name (for example "Compliance ▾") and carries the
    highlight.
- **G8. No late shifts.** The late shifts measured in §2 are fixed where they start. No main screen shifts by more than 0.01 (layout
  shift) in the 2 s after it appears.
- **G9. A sliding highlight in the other modules.**
  - Masters, HR, Costing, Fluence and General Accounting's Reports page keep their grouped bars, and their highlight slides too, by
    the same technique inside the shared `GroupedTabs`.
  - Nothing else about those bars changes: layout, captions, widths, badges and sideways scrolling stay as they are.

## 4. Non-goals

- **Pages and links.** No page, route or URL changes. Every page stays reachable; the eight under More take one more click.
- **Other navigation.** These stay as they are:
  - the app's left sidebar and its five General Accounting links;
  - the module header (drill path, find bar, top menu);
  - the Gateway's own menu;
  - the keys of `keys.js`;
  - the command palette.
- **The keyboard sweep.** Arrow keys along the bar, and "keyboard everywhere", are the next queued prompt
  (`2026-11-21-ga-keyboard-everywhere-PARKED-prompt.md`), so they are not part of this design. The bar keeps today's keyboard
  behaviour: Tab to a tab, then Enter or Space. More behaves as a standard menu button:
  - Enter, Space or ↓ opens it;
  - ↑ and ↓ move through it;
  - Enter picks;
  - Esc closes it.
- **Sub-tabs inside a page** (Receivables', Reports', Setup's and the like) keep their own switching. Only a switch from one General
  Accounting screen to another gets the hold-then-swap.
- **No remembered figures** between visits (approach 3, not taken).
- **No sticky bar.** The bar scrolls with the page, as today. General Accounting's screens already pin about a dozen things to the
  window's edges as you scroll (table heads and side columns at the top, form footers at the bottom), and a bar stuck to the top
  would cover the ones at the top.
- **No dark mode** (memory).

## 5. Anti-goals: what would make this a failure even if it works

- Figures shown as current when they are not.
- Text arriving line by line. The page appears as one unit (memory `ci-erp-no-staggered-text-entrance`: "keep the pop effect").
- A click that seems to do nothing. The highlight moves at once, and any wait shows the progress line.
- A keyboard-first screen losing its cursor. A screen that puts the cursor in its first field on opening (voucher entry, the list of
  ledgers, the Gateway's menu) must still do so after a switch.
- Two screens' keys live at once.
- A change to Masters, HR, Costing or Fluence beyond the sliding highlight. Those modules are live.

## 6. Constraints

- **No commits, pushes, deploys or migrations anywhere but the local preview** (CLAUDE.md). Commit, ship and deploy happen only on
  Anik's word in the session that does them.
- **Stack:**
  - React 18.3, react-router-dom 6.30 (`BrowserRouter` with `<Routes>`, not a data router), Vite 6 and Tailwind;
  - **no new dependency**.
- **The ERP's client baseline:** no `Object.hasOwn`, no `.at(`. Existing pins enforce both.
- **Pins that change with this design:**
  - `server/src/ga-shell.test.js` pins `{!onGateway && <GaNav />}`;
  - `server/src/ga-foundation.test.js` pins "GaNav = the shared GroupedTabs, drawn between BookSwitch and Routes" and today's routes
    (around lines 380–404);
  - `server/src/ga-wiring.test.js` describes and holds the bar (its comment near line 128, a pin near line 299).

  They are updated to the new rules, not deleted.
- **The reload when code fails to load.** `client/index.html` reloads the page when a page's code fails to load. It listens for
  Vite's `vite:preloadError`, which Vite 6 fires when a dynamic import fails, and reloads up to twice a minute, with no check for
  an open form. It is the live self-heal for a stale chunk after a deploy (memory: do not rebuild).
  - Any code this design loads in the background can set it off.
  - So background loading is limited to the moment the module opens (§8.4).
  - `index.html` is not changed.
- **Shared code.** `GroupedTabs` in `ui.jsx` is shared with live modules.
- **Public repository.** Tests and fixtures use invented data only.

## 7. Approaches considered

The real choice is what the person sees between clicking a tab and the new page being ready, because every page fetches its figures
after it mounts.

1. **Hold, then swap (picked).** GitHub and YouTube work this way.
   - The highlight slides at once.
   - The page on screen stays until the new page's code and first figures are in, capped at about 0.7 s, with a thin line under the
     bar while it waits.
   - Then the new page appears complete in one step.
   - **Gains:** no blank, no half-drawn page, no growth. It is one change in the module's frame, so every page, including future
     ones, gets it. Only two pages are touched, so that their own lazy parts are counted (§8.3).
   - **Costs:**
     - a click waits for the figures, up to the cap;
     - for that moment two screens are alive (the shown one and the one being prepared), which needs care with keys and focus
       (§8.3).
2. **Placeholders.** Stripe's dashboard works this way.
   - The new page opens at once with grey blocks where figures and rows will go, and the figures fill in without moving anything.
   - **Gains:** instant response.
   - **Costs:**
     - a grey flash on most switches, which is itself a visible switch, the thing Anik objected to;
     - reworking the loading state of about 20 pages and 60 lists (65 "Loading…" states today across about 40 files).
3. **Remember each page.** A page already opened comes back at once with its last figures, then refreshes quietly.
   - **Gains:** the fastest on revisits.
   - **Costs:**
     - for a moment it can show figures a few seconds old, which accounts should not;
     - the ERP's safe response cache (`responseCache.js`) cannot vouch for General Accounting's `ga_*` tables, so it would need a
       cache of its own;
     - a first visit still needs 1 or 2.

**Common to all three, and part of this design:**
- load every page's code in the background (§8.4);
- draw the bar on the Gateway (§8.2);
- fix the late shifts where they start (§8.5).

## 8. The design

### 8.1 The bar

- **`lib/general-accounting/nav.js` gains the row's two lists:** the main row (G1's seven, in order) and More (G1's eight, in order).
  - The page keys and paths are today's.
  - `gaNavKey` and `gaNavPath` keep working for every page, so the keyboard layer, the Gateway and the tests that use them are
    untouched.
  - `GA_NAV_GROUPS` goes away once nothing uses it.
  - The split of tabs between the row and More at a given width is a pure function in `nav.js`, so it can be tested without a
    browser. It takes the tabs' widths, the rail's width, More's width and the active key, and returns the tabs shown and the tabs
    moved into More.
- **`GaNav` draws a single row** in the same glass trough as today, with the tabs as buttons (`aria-current` on the active one) and
  then the More button (`aria-haspopup="menu"`, `aria-expanded`).
- **The highlight** is one element inside the rail, with today's gradient and shadow (`GT_ACTIVE`).
  - It is placed under the active tab by `transform: translateX(…)` and `width`, measured from the tab, and moves there over about
    250 ms with the app's ease.
  - The active tab's text turns white as the pill arrives.
  - On first draw the pill is placed without moving.
- **Measuring:**
  - a `ResizeObserver` on the rail;
  - a re-measure after the web fonts load (`document.fonts.ready`);
  - a re-measure when the rail's width changes.
- **More's menu** opens under the More button, in the ERP's own menu look.
  - It is drawn with `data-ci-overlay`, so `gaOverlayOpen()` and the hotkey layer treat it like the ERP's other pop-ups.
  - It lists the tabs moved there by width, then the eight More pages, by name.
  - The page on screen is marked in the list.
  - It closes on a pick, on an outside click and on Esc.
- **The More tab's label** is "More ▾". When the page on screen is in More, it is that page's name with ▾, and the highlight sits
  on it.
- **Hidden on paper** (`no-print`), as today.

### 8.2 The bar on every screen

- `GeneralAccounting.jsx` draws `<GaNav />` on every screen; the `onGateway` test goes.
- The Gateway's own top spacing is checked so that its heading starts where every other page's heading starts. This is verified by
  measurement: the same top on every main screen.

### 8.3 The switch: hold, then swap

A new piece of the shell replaces today's single `<Suspense><Routes key={book.id}>…</Routes></Suspense>`. The builder names it.

**Screens.**
- It keeps a short list of screens, keyed and in a stable order, so React never remounts a screen when its role changes.
- Normally the list holds one screen: the screen on show, drawn with `<Routes location={shown}>`.
- **Same screen or new screen.** Two locations are the same screen when they fall on the same entry of `GA_ROUTES`
  (`gaRouteOf(pathname)`; `null`, the "No such screen" route, counts as one entry).
  - **Same screen.** A move within it (a page's own tab in its path, a query change) re-renders the screen with the new location,
    exactly as today. There is no hold.
  - **New screen.** A move to another entry starts a switch.
- **Voucher entry is drawn over the page you came from.**
  - `vouchers/new/:type` (F4–F9, Alt+F5, Alt+F6, the Gateway, Go To) is a dialog, not a page. Its form is a `GaDialog` portalled
    to `<body>`, which no hidden layer can hide, and whose Esc is its own window listener.
  - So a switch to voucher entry from a screen on show has no hold:
    - the screen on show stays exactly as it is, underneath;
    - the voucher-entry screen is added over it, with its page part (the "New Sales" header) not drawn;
    - only its dialog shows, at once, as today.
  - While the dialog is open, the bar keeps its highlight on the page underneath.
  - Leaving voucher entry removes it at once, so its dialog closes at once:
    - **back to the page underneath (Esc):** that page is simply there, as it was, at the same scroll, and nothing is fetched
      again;
    - **to another screen (Save opens the voucher in the Day Book):** the page underneath is the screen being left, and the switch
      to the Day Book is an ordinary hold-then-swap.
  - Voucher entry opened with no page under it (a reload, a link from outside the module) is drawn as today, header and all.
  - `vouchers/:id` (a voucher by its address) only redirects to the Day Book, so it is never shown and needs nothing of its own.
- **A switch.** The incoming screen is drawn in its own `<Suspense>`, with `<Routes location={incoming}>`, at the same width:
  - laid over the shown screen;
  - transparent (`opacity: 0`);
  - not clickable (`pointer-events: none`);
  - hidden from screen readers (`aria-hidden`).
- **Dialogs and drawers wait for their screen.**
  - A `GaDialog` or `Drawer` (General Accounting's own, both portalled to `<body>`) that a screen opens while it is being prepared
    is not drawn until that screen is shown. An example is the Day Book opening the saved voucher's detail from `?voucher=`.
  - Both read the screen's state from the same context as the keys.
  - The builder lists any of the ERP's own dialogs (`ui.jsx`) that a General Accounting screen opens by itself as it mounts, and
    treats them the same way.
- **Ready** means all of these are true:
  - **the incoming screen's code has loaded,** including the parts it loads on its own: Reports' report bodies, and voucher
    entry's forms. The shell and those two pages load their parts through one shared loader that counts each load in flight;
  - **every request to the server started since the switch began has settled,** and nothing new has started for about 80 ms. A
    request that fails counts as settled.
- **The cap.** Once about 0.7 s has passed since the click, the figures are no longer waited for, but the code always is.
  - A screen is never shown before its code has arrived, so "Loading…" never takes the page's place.
  - On a slow connection, the page being left stays, with the progress line, until the code is in.
- **Counting requests.**
  - `api.js` keeps a count of requests in flight, with a way to subscribe, at its single `request()` and upload paths.
  - The builder may count only General Accounting's own `/general-accounting/…` requests, if the app's background traffic (the
    bell, chat) would otherwise hold a switch to the cap.
- **On ready, in one frame:**
  - the shown screen is removed;
  - the incoming screen becomes the shown one. It is the same React instance, not remounted and not fetched again; it stops being
    laid over, becomes opaque and clickable, and appears with the app's one-unit pop (a fade with a slight rise, about 160 ms, the
    whole page at once);
  - the window scrolls to the top if it was not there.
- **Latest click wins.** A switch that starts while another is waiting replaces the waiting one.
- **The progress line** is a 2 px systemBlue line along the top edge of the window, above the app's own top bar (which stays in
  view as the page scrolls, `TopBar.jsx`).
  - It appears only once a switch has waited more than about 120 ms, and runs until the swap.
  - It is hidden on paper.
- **Keys.**
  - A screen being prepared has its keys off. `useGaHotkeys` (`lib/general-accounting/hotkeys.js`) skips the registrations made
    inside an incoming screen, which it learns from a context the screen list provides, until that screen is shown.
  - This matters because the hotkey layer lets the most recently mounted registration win, and the incoming screen is always the
    most recent.
  - Only the shown screen's keys and the shell's own keys work.
- **Focus.**
  - A screen that puts the cursor in its first field does so while it is being prepared. An element at `opacity: 0` still takes
    focus.
  - So typing straight after a switch lands in the new screen: Tally's type-ahead.
  - Not `inert` and not `visibility: hidden`: both would refuse that focus.
- **Drill path, book switch and print.**
  - The drill path is unchanged. The shell tracks steps by the real location, so it names the new screen as the click happens.
  - The book switch is unchanged: a new book draws everything afresh, as today (the key on the screens).
  - The voucher print route goes through the same swap. Nothing changes on paper.

### 8.4 Loading the pages' code ahead

- **When the module opens,** meaning the shell has its `/general-accounting/me` answer, the shell loads, all at once, through the
  same loaders the routes use, the code of:
  - the bar's fifteen pages;
  - the voucher forms.
- **Never later.**
  - A page whose code is still missing loads it when a switch to it begins, and the hold covers the wait (§8.3).
  - Report bodies load when Reports opens, inside its hold.
- **Why only then.** `index.html` reloads the page when code fails to load (§6).
  - At the moment the module opens, nothing has been typed, so a reload costs nothing.
  - Later, a background load that fails (a deploy landing mid-session, a network blip) would reload the page under someone's
    half-typed voucher.
  - Loading a page's code when the pointer rests on its tab was considered and dropped for the same reason.
- **Effect:** most switches wait only for figures.

### 8.5 The late shifts

- **The Day Book's and Receivables' table heading** grows by 20 px about 1 s after opening, at 1440 px. The cause is not yet known
  (a column that appears or widens late, a heading that wraps).
- **The Gateway's block below the attention strip** moves down 56 px about 0.9 s after opening (something above it arrives late).
- **The builder:**
  - finds each cause and fixes it there, for example by reserving the space;
  - then measures all fifteen main screens with the same recorder, after the swap;
  - fixes any shift over 0.01 within the first 2 s (G8).

### 8.6 The sliding highlight in `GroupedTabs`

- `GroupedTabs` draws its active pill as one moving element inside the scrolling rail, by the technique of §8.1. The pill sits in
  the rail's scrolled content, so it moves with the scroll.
- It slides across group boundaries.
- Everything else stays as it is: layout, captions, widths, the orange badge on a tab, the edge fades, and the nudge that brings the
  active pill into view on a narrow screen.

## 9. Proof

- **Pure tests** (`node --test`, `server/src/*.test.js`, importing the pure `nav.js` by relative path, as today). They cover:
  - the main row and More lists;
  - `gaNavKey` for every route;
  - the split by width, including the active tab being moved into More;
  - "same screen or new screen" for pairs of paths;
  - readiness: code loaded, requests settled, the quiet period and the cap.

  The last is a pure rule over events and times, so it is testable without React.
- **Pins updated:**
  - the bar is drawn on the Gateway;
  - `GaNav` no longer uses `GroupedTabs`;
  - `useGaHotkeys` skips an incoming screen's keys;
  - `api.js` counts requests in flight.
- **On the local preview, at 1440 × 900 and at 1024 × 768,** the same recorder as §2, through the circuit Vouchers → Receivables →
  Reports → Gateway → Overview → (More) Compliance → Setup, once on first visits and once on revisits. Expected:
  - no "Loading…" at any point;
  - layout shift ≤ 0.01 per switch;
  - the page heading's top the same on every screen;
  - the pill's `transform` changing over about 250 ms;
  - at 1024 px, the tabs that do not fit in More, and none cut off.
- **Keyboard checks:**
  - after a switch to voucher entry by its key, typing lands in its first field;
  - during a switch, the screen being left keeps its keys and the incoming one's are off.
- **Voucher entry:**
  - F8 from Receivables shows the form over Receivables, and the bar stays on Receivables;
  - Esc returns to Receivables at the same scroll, with no request sent;
  - Save shows the Day Book with the voucher open, and the form and the voucher's detail are never on screen together.
- **Reports on a first visit:** no report placeholder is visible after the swap.
- **For Anik:** before and after screenshots of the bar, and a short recording of a few switches if the tools allow. Otherwise, a
  strip of frames taken across one switch.
- **The full suite and build:** `npm run verify` stays green.

## 10. Left to the builder

- Exact sizes and padding within about 40 px; the progress line's look; the appear timing within 120–200 ms; the cap within
  0.5–1 s and the quiet period within 50–150 ms, tuned on the preview.
- Names of new files, components and exports.
- The cause and fix of each late shift (§8.5).
- Whether request counting is limited to `/general-accounting/…` (§8.3).

## 11. Calls I made, for Anik to check

1. **The seven tabs on the row and More's order** (G1), as he was shown them when he picked A.
2. **Hold, then swap,** capped at about 0.7 s, with the progress line after about 120 ms.
3. **The bar scrolls with the page, as today, and is not sticky:** a stuck bar would cover the table heads the screens already pin
   to the top.
4. **Tabs that don't fit move into More** instead of the row scrolling sideways.
5. **On a page that lives in More,** the More tab takes the page's name and the highlight.
6. **More's list shows names only,** with no icons.
7. **The same sliding highlight** in Masters, HR, Costing and Fluence, and nothing else changed there.
8. **The app's left sidebar keeps its five General Accounting links.**

Settled after the reviewer's read (24 Nov):

9. **Voucher entry opens over the page you're on, and Esc returns you to that page as it was:** same scroll, nothing fetched
   again. Today, Esc rebuilds the page.
10. **Page code loads ahead only when the module opens,** never in the background later, because a failed load reloads the page.
    `index.html` stays as it is.
11. **A page is never shown before its code has arrived,** even past the 0.7 s cap. The cap only stops the wait for figures.
12. **The progress line runs along the top edge of the window,** so it shows even when the bar is scrolled out of view.
