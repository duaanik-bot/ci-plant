import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { GA_SWITCH_CAP_MS, GA_SWITCH_LINE_MS, GA_SWITCH_QUIET_MS, gaBarPath, gaEntryReplacesSwitch, gaIsOverScreen, gaSameScreen, gaScreenKeysFire, gaScreenKeysLive, gaScreenOf,
  gaOpenState, gaScreenShowsDialogs, gaScreensAfter, gaScreensFirst, gaScreensSwapped, gaSwitchCancel, gaSwitchEsc, gaSwitchReady } from '../../client/src/lib/general-accounting/screens.js';
import { gaStepsAfter } from '../../client/src/lib/general-accounting/nav.js';

import { gaLoadAhead } from '../../client/src/lib/general-accounting/loadAhead.js';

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

test('an empty list shows its location at once (rule 1; GaScreens starts from gaScreensFirst); a move within a screen re-renders it in place', () => {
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

// Final review F10: a move gives back the very item it does not change, so GaScreens' memo(Screen) holds for it and the screen is not
// drawn again; only the item that wore the swap's fade is rebuilt, once, without it.
test('an item a move does not change is the same object, so the screen it draws is not drawn again (final review F10)', () => {
  let list = step([], at('/receivables'), 1);
  const page = list[0];
  list = step(list, at('/payables'), 2);
  assert.equal(list[0], page, 'a switch starts: the page on show is the same object');
  list = step(list, at('/banking'), 3);
  assert.equal(list[0], page, 'latest click wins: still the same object');
  const incoming = list[1];
  list = step(list, at('/banking', 'b4', '?tab=cheques'), 4);
  assert.equal(list[0], page, 'the screen being prepared follows its own move; the page on show is untouched');
  assert.notEqual(list[1], incoming, 'the item that moved is a new object, at its new location');
  let swapped = gaScreensSwapped(list);
  assert.equal(swapped[0].fade, true);
  swapped = step(swapped, at('/overview'), 5);
  const shown = swapped[0];
  assert.ok(!('fade' in shown), 'the fade is worn once: the item is rebuilt without it');
  swapped = step(swapped, at('/vouchers'), 6);
  assert.equal(swapped[0], shown, 'and kept from then on');
  let over = step([], at('/receivables'), 7);
  over = step(over, at('/vouchers/new/sales'), 8);
  const under = over[0];
  over = step(over, at('/vouchers/new/purchase'), 9);
  assert.equal(over[0], under, 'voucher entry moving to another type: the page underneath is the same object');
  const frozen = Object.freeze([Object.freeze({ ...page })]);
  assert.doesNotThrow(() => step(frozen, at('/payables'), 10), 'still pure: the list it was given is never written');
});

test("memo(Screen) holds: every prop GaScreens gives a screen is stable, the shell's route list included (final review F10)", () => {
  const src = noComments(client('components/general-accounting/shell/GaScreens.jsx'));
  assert.match(src, /const Screen = memo\(function Screen\(\{ item, routes, markCode \}\)/);
  assert.match(src, /<Screen key=\{item\.id\} item=\{item\} routes=\{routes\} markCode=\{markCode\} \/>/, 'nothing else, and nothing made afresh in the render');
  assert.match(src, /const markCode = useCallback\(id => \{[\s\S]*?\}, \[\]\);/);
  const shell = noComments(client('pages/general-accounting/GeneralAccounting.jsx'));
  const start = shell.indexOf('const routesFor = useCallback(location => {');
  assert.ok(start >= 0, 'the route list is a callback, the same function while the five things every page is given are the same');
  assert.ok(start < shell.indexOf('if (!me) {'), 'a hook: before the shell returns early');
  assert.match(shell.slice(start), /^const routesFor = useCallback\(location => \{\s*const props = \{ me, book, can, setBook, reloadMe \};[\s\S]*?\}, \[me, book, can, setBook, reloadMe\]\);/);
});

// Final review F5 (re-graded Important: the auditor, CA and staff roles are view-only): voucher entry drawn over a page has no page
// part on show, so a notice drawn there instead of a form (no access, a type that is none, a form not in this copy) was seen by no one,
// and the page underneath sat deaf until Esc. Every such notice is a dialog, which shows over a page and reached directly alike, and
// Esc closes it, back where the user came from (the shell's back: over a page, that page as it was).
test('voucher entry never fails silently over a page: whatever it says instead of a form is a dialog that Esc closes; Pending Orders offers Bill only to a login that can enter vouchers (final review F5)', () => {
  const entry = noComments(client('components/general-accounting/shell/VoucherEntry.jsx'));
  assert.match(entry, /import GaDialog from '\.\/GaDialog\.jsx';/);
  const notice = /function EntryNotice\(\{ title, book, onClose, children \}\) \{([\s\S]*?)\n\}\n/.exec(entry);
  assert.ok(notice, 'one notice, drawn one way');
  assert.match(notice[1], /<GaDialog open onClose=\{onClose\} title=\{title\} subtitle=\{book\.name\} keys=\{\[\{ key: 'Esc', label: 'Go back' \}\]\}>/,
    'in a dialog, portalled to <body>: drawn over a page too, its Esc its own');
  assert.match(notice[1], /<PageHeader title=\{title\} subtitle=\{book\.name\} \/>/, 'reached directly, the page part keeps its header, as today');
  assert.equal((entry.match(/<EntryNotice /g) || []).length, 3, 'no such type, no access, a form not in this copy');
  assert.match(entry, /if \(!spec\) \{\s*return <EntryNotice title="No such voucher type" book=\{book\} onClose=\{shell\.back\}>/);
  assert.match(entry, /if \(!can\('enter'\)\) \{\s*return <EntryNotice title=\{`New \$\{spec\.label\}`\} book=\{book\} onClose=\{shell\.back\}>This login can't enter vouchers in \{book\.name\}\.<\/EntryNotice>;/);
  assert.match(entry, /return <EntryNotice title=\{`New \$\{spec\.label\}`\} book=\{book\} onClose=\{shell\.back\}>The \{spec\.label\} form is being built/);
  assert.ok(!/ShellNotice|ci-form-panel/.test(entry), 'nothing of the kind is left in the page part, which is not drawn over a page');
  const pending = noComments(client('components/general-accounting/reports/PendingOrders.jsx'));
  assert.match(pending, /export default function PendingOrders\(\{ book, can, tab, query, change, today, version \}\)/);
  assert.match(pending, /\{can\('enter'\) && \(\s*<Button size="sm" variant="secondary" onClick=\{e => \{ e\.stopPropagation\(\); bill\(r\); \}\}/,
    "Bill, like the menu's voucher items (cap: 'enter') and the shell's door to voucher entry, only for a login that can enter vouchers");
});

// Final review F11: Save goes straight to the Day Book's ?voucher= (VoucherEntry.jsx), so the address VoucherOpen redirects from is
// never on the way: over a page, one ordinary hold from that page to the Day Book; reached directly, the Day Book in its place at once
// (rule 6, P3), never an empty VoucherOpen.
test('Save straight to the Day Book: over a page, one hold from that page; reached directly, the Day Book at once; never a voucher by its address (final review F11)', () => {
  let list = step([], at('/receivables'), 1);
  list = step(list, at('/vouchers/new/journal'), 2);
  list = step(list, at('/vouchers', 'v3', '?voucher=31'), 3);
  assert.deepEqual(roles(list), ['shown:/receivables', 'incoming:/vouchers?voucher=31'], 'the page underneath on show, the Day Book with the voucher prepared');
  assert.deepEqual([list[1].id, list[1].startedAt], [3, 30], 'one hold, from the save');
  list = gaScreensSwapped(list);
  assert.deepEqual(roles(list), ['shown:/vouchers?voucher=31']);
  let direct = gaScreensFirst(at('/vouchers/new/journal'), { id: 4, now: 40, mark: 4 });
  direct = step(direct, at('/vouchers', 'v5', '?voucher=32'), 5);
  assert.deepEqual([...roles(direct), direct[0].id], ['shown:/vouchers?voucher=32', 5], 'reached directly: the Day Book at once, in its place');
});

test('voucher entry reached directly is drawn as today, and leaving it switches at once (ruling P3)', () => {
  let list = step([], at('/vouchers/new/journal'), 1);
  assert.deepEqual(roles(list), ['shown:/vouchers/new/journal']);
  list = step(list, at('/vouchers'), 2);
  assert.deepEqual(roles(list), ['shown:/vouchers']);
  assert.equal(list[0].id, 2);
});

// Task 9b: the module's first screen (GaScreens mounts: the module opens from the sidebar, a reload, a bookmark, a book switch) is
// held like a switch, so a screen opened directly appears whole too (G8); voucher entry reached directly stays drawn as today (P3).
test("the module's first screen is prepared like a switch, nothing on show until its swap; voucher entry reached directly is shown at once (ruling P3)", () => {
  let list = gaScreensFirst(at('/receivables'), { id: 1, now: 100, mark: 7 });
  assert.deepEqual(roles(list), ['incoming:/receivables']);
  assert.deepEqual([list[0].id, list[0].startedAt, list[0].mark, 'fade' in list[0]], [1, 100, 7, false]);
  assert.equal(gaBarPath(list), GA('/receivables'), 'the bar lights the target at once');
  assert.deepEqual([gaScreenKeysLive(list[0].role), gaScreenShowsDialogs(list[0].role)], [false, false], 'its keys are off and its dialogs wait');
  list = gaScreensSwapped(list);
  assert.deepEqual(roles(list), ['shown:/receivables']);
  assert.deepEqual([list[0].id, list[0].fade], [1, true], "a switch's own swap: the same screen, whole, with the fade");
  const gateway = gaScreensFirst(at(''), { id: 2, now: 5, mark: 0 });
  assert.deepEqual(roles(gateway), ['incoming:']);
  assert.equal(gaBarPath(gateway), GA(''));
  const entry = gaScreensFirst(at('/vouchers/new/journal'), { id: 3, now: 5, mark: 0 });
  assert.deepEqual(roles(entry), ['shown:/vouchers/new/journal']);
  assert.ok(!('startedAt' in entry[0]) && !('fade' in entry[0]), 'drawn as today, header and all: no wait, no fade');
});

test('a click during the first hold prepares the new screen in its place: still nothing on show, a new wait; a move within it is followed; voucher entry opens over the page being prepared, which Esc and Save leave from', () => {
  let list = gaScreensFirst(at('/receivables'), { id: 1, now: 10, mark: 1 });
  list = step(list, at('/payables'), 2);
  assert.deepEqual(roles(list), ['incoming:/payables'], 'never shown half-drawn: the new location is the first screen now');
  assert.deepEqual([list[0].id, list[0].startedAt, list[0].mark], [2, 20, 2], 'latest click wins: a wait of its own, from the click');
  assert.equal(gaBarPath(list), GA('/payables'));
  list = step(list, at('/payables', 'p3', '?tab=bills'), 3);
  assert.deepEqual(roles(list), ['incoming:/payables?tab=bills']);
  assert.deepEqual([list[0].id, list[0].startedAt], [2, 20], 'the same screen: followed, its wait not restarted');
  // F8 (a shell key, live during the hold): the page being prepared is kept, under the form, as any page voucher entry opens over.
  list = step(list, at('/vouchers/new/sales'), 4);
  assert.deepEqual(roles(list), ['under:/payables?tab=bills', 'over:/vouchers/new/sales'], 'F8 during the first hold: the page being prepared stays, under the form');
  assert.deepEqual(list.map(s => s.id), [2, 4], 'the same page instance, never thrown away');
  assert.equal(gaBarPath(list), GA('/payables'), 'the bar stays on that page');
  const esc = step(list, at('/payables', 'p3', '?tab=bills'), 5);
  assert.deepEqual([...roles(esc), esc[0].id], ['shown:/payables?tab=bills', 2], 'Esc: the same page comes back as shown, and nothing new is prepared');
  let saved = step(list, at('/vouchers/14'), 6);
  assert.deepEqual([...roles(saved), saved[0].id], ['shown:/payables?tab=bills', 'incoming:/vouchers/14', 2], 'Save: the page underneath is on show, the Day Book an ordinary hold');
  saved = step(saved, at('/vouchers', 'v14', '?voucher=14'), 7);
  assert.deepEqual(roles(saved), ['shown:/payables?tab=bills', 'incoming:/vouchers?voucher=14'], 'a voucher by its address is never on show');
  // The review's trace: the Gateway opened directly, F8 during its first hold, then Esc (navigate(-1)).
  let gw = gaScreensFirst(at('', 'k1'), { id: 1, now: 10, mark: 1 });
  gw = step(gw, at('/vouchers/new/sales', 'k2'), 2);
  assert.deepEqual(roles(gw), ['under:', 'over:/vouchers/new/sales']);
  gw = step(gw, at('', 'k1'), 3);
  assert.deepEqual([...roles(gw), gw[0].id], ['shown:', 1], 'Esc returns to the Gateway that was being prepared, not a fresh one drawn at once');
});

test('the first screen redirecting as it mounts gives a prepared Day Book: a voucher by its address (VoucherOpen) and the Gateway\'s ?voucher= link are never on show', () => {
  let list = gaScreensFirst(at('/vouchers/12'), { id: 1, now: 10, mark: 1 });
  assert.deepEqual(roles(list), ['incoming:/vouchers/12']);
  list = step(list, at('/vouchers', 'v12', '?voucher=12'), 2);
  assert.deepEqual(roles(list), ['incoming:/vouchers?voucher=12']);
  assert.deepEqual([list[0].id, list[0].startedAt, list[0].mark], [2, 20, 2], 'the Day Book, prepared from the redirect');
  assert.equal(gaBarPath(list), GA('/vouchers'));
  list = gaScreensFirst(at('', 'g1', '?voucher=12'), { id: 3, now: 30, mark: 3 });
  assert.deepEqual(roles(list), ['incoming:?voucher=12']);
  list = step(list, at('/vouchers', 'g2', '?voucher=12'), 4);
  assert.deepEqual(roles(list), ['incoming:/vouchers?voucher=12']);
  list = gaScreensSwapped(list);
  assert.deepEqual([...roles(list), list[0].id, list[0].fade], ['shown:/vouchers?voucher=12', 4, true]);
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

// Final review F3 (a deliberate change to spec §9's "the screen being left keeps its keys", flagged for Anik): while a switch waits, the
// page on show keeps its dialogs and what its key bar and the shortcut sheet draw, but none of its keys fire. Only the registrations
// made outside every screen do (the shell's keys, the bar's More menu, the shell's dialogs, the switch's own Esc), so F8 is voucher
// entry over the page on show, never that page's own form, which the swap would then take away with whatever was typed in it.
test('while a switch waits no screen\'s keys fire; otherwise a screen\'s keys fire where they are live (final review F3)', () => {
  const roles = ['shown', 'over', undefined, 'incoming', 'under'];
  assert.deepEqual(roles.map(r => gaScreenKeysFire(r, false)), roles.map(gaScreenKeysLive), 'no switch waiting: as before');
  assert.deepEqual(roles.map(r => gaScreenKeysFire(r, true)), [false, false, false, false, false], 'a switch waiting: none, the page on show included');
  assert.deepEqual(roles.map(gaScreenShowsDialogs), [true, true, true, false, true], 'its dialogs stay drawn');
});

// Final review F4: Esc while a switch waits stays on the page on show, whatever has the cursor (the screen being prepared may have put
// it in its own field, which a blur would leave invisible). It goes back through this visit's own history to that page's entry when it
// is there — one step after a click, more after clicks made while it waited — and otherwise puts that page's address in place of the
// screen being prepared (a switch by Back or Forward, or one that replaced the page's entry). The list then drops what was being
// prepared and keeps the page (rules 2 and 4).
test('gaSwitchCancel: back to the page on show\'s own entry when this visit holds it, else its address in place (final review F4)', () => {
  const R = { pathname: GA('/receivables'), search: '?tab=ageing', key: 'r1' };
  const steps = keys => keys.map(key => ({ key, path: `/${key}` }));
  assert.deepEqual(gaSwitchCancel(steps(['g0', 'r1', 'v2']), R), { back: -1 }, 'a click pushed the screen being prepared: one step back');
  assert.deepEqual(gaSwitchCancel(steps(['r1', 'v2', 'b3']), R), { back: -2 }, 'two clicks while it waited: back to the page itself, not to the first click');
  assert.deepEqual(gaSwitchCancel(steps(['g0', 'v2']), R), { to: GA('/receivables?tab=ageing'), replace: true }, 'the page\'s entry is gone (a replace, or Back from it): its address, in place');
  assert.deepEqual(gaSwitchCancel(steps(['r1']), R), { to: GA('/receivables?tab=ageing'), replace: true }, 'never a step forward or none at all');
  assert.deepEqual(gaSwitchCancel([], { pathname: GA('/vouchers'), key: 'x' }), { to: GA('/vouchers'), replace: true });
  // and the list takes either move back as a cancel: the screen being prepared goes, the page on show stays, the same object
  let list = step([], at('/receivables', 'r1', '?tab=ageing'), 1);
  const page = list[0];
  list = step(list, at('', 'g2'), 2);
  assert.deepEqual(roles(list), ['shown:/receivables?tab=ageing', 'incoming:']);
  const back = step(list, at('/receivables', 'r1', '?tab=ageing'), 3);
  assert.deepEqual([...roles(back), back[0].id], ['shown:/receivables?tab=ageing', 1], 'navigate(-1): back on the page, nothing prepared');
  const replaced = step(list, at('/receivables', 'r9', '?tab=ageing'), 4);
  assert.deepEqual([...roles(replaced), replaced[0].id], ['shown:/receivables?tab=ageing', 1], 'its address in place: the same');
  assert.equal(page.id, 1);
});

// F3's own case, through to Esc: F8 during a hold that a click started. Voucher entry is drawn over the page on show (rule 5), so in the
// history too it takes the place of the screen that was being prepared and never shown; Esc from the form (the shell's back, one step)
// then returns to that page as it was (spec §8.3), not to the page that was clicked.
test('voucher entry opened while a click\'s switch waits takes the clicked screen\'s place in the history; otherwise it is pushed as ever (final review F3)', () => {
  const R = { pathname: GA('/receivables'), search: '', key: 'r1' };
  const steps = keys => keys.map(key => ({ key, path: `/${key}` }));
  const entry = GA('/vouchers/new/sales');
  assert.equal(gaEntryReplacesSwitch({ shown: R, push: true }, steps(['r1', 'v2']), entry), true, 'a click, then F8: the form replaces the clicked screen');
  assert.equal(gaEntryReplacesSwitch({ shown: R, push: true }, steps(['r1', 'v2']), `${entry}?party=4&order_lines=7`), true);
  assert.equal(gaEntryReplacesSwitch({ shown: R, push: true }, steps(['r1', 'v2']), GA('/banking')), false, 'another screen: latest click wins, pushed as ever');
  assert.equal(gaEntryReplacesSwitch(null, steps(['r1', 'v2']), entry), false, 'no switch waiting: pushed as ever');
  assert.equal(gaEntryReplacesSwitch({ shown: null, push: true }, steps(['v2']), entry), false, "the module's first hold: nothing on show to return to");
  assert.equal(gaEntryReplacesSwitch({ shown: R, push: true }, steps(['g0', 'v2']), entry), false, "a click made after the page's own entry went (a Back from it, or a replace): pushed");
  // the list: the clicked screen dropped, the form over the page on show; Esc back one step returns that page, the same object
  let list = step([], at('/receivables', 'r1'), 1);
  const page = list[0];
  list = step(list, at('/vouchers', 'v2'), 2);
  list = step(list, at('/vouchers/new/sales', 'e3'), 3);
  assert.deepEqual(roles(list), ['under:/receivables', 'over:/vouchers/new/sales']);
  list = step(list, at('/receivables', 'r1'), 4);
  assert.deepEqual([...roles(list), list[0].id], ['shown:/receivables', page.id], 'Esc: Receivables as it was, nothing prepared');
});

test('GaScreens tells the keyboard layer while a switch waits and whether a push made it; its own Esc, whatever has the cursor, cancels a push\'s switch and otherwise climbs as the shell\'s Esc does, without the field blur; the shell opens voucher entry in the clicked screen\'s place (final review F3, F4; re-review N1)', () => {
  const src = noComments(client('components/general-accounting/shell/GaScreens.jsx'));
  assert.match(src, /import \{ useLocation, useNavigate, useNavigationType \} from 'react-router-dom';/);
  assert.match(src, /const navType = useNavigationType\(\);/);
  assert.match(src, /setList\(gaScreensAfter\(list, location, \{ id: nextId\(\), now: performance\.now\(\), mark: requestMark\(\), nav: navType \}\)\);/,
    'every move tells the rules how it was made');
  const on = src.indexOf('gaSwitchWaits(state);');
  assert.ok(on >= 0, 'GaScreens says when a switch waits');
  const effect = src.slice(src.lastIndexOf('useLayoutEffect(() => {', on), src.indexOf(']);', on) + 3);
  assert.match(effect, /^useLayoutEffect\(\(\) => \{\s*const state = incoming \? \{ shown: shownLocation, push: incoming\.push === true \} : null;\s*waiting\.current = state;\s*gaSwitchWaits\(state\);\s*return \(\) => \{ waiting\.current = null; gaSwitchWaits\(null\); \};\s*\}, \[incomingId, shownLocation\]\);$/,
    'a layout effect: in step with the commit that starts or ends the wait, before any key can be pressed; cleared when the screens go');
  assert.match(src, /useGaHotkeys\(\[\{ key: 'Esc', run: onEsc, inInputs: true, when: \(\) => Boolean\(waiting\.current && waiting\.current\.shown\) && !gaOverlayOpen\(\) \}\], \{ scope: 'Switch' \}\);/,
    'live only while a switch waits with a page on show and nothing is open over it; in a field too; no label, so nothing it draws changes');
  assert.match(src, /const to = gaSwitchEsc\(state, shellRef\.current\.steps\);\s*if \(to\.climb\) shellRef\.current\.back\(\);\s*else if \(to\.back\) navigate\(to\.back\);\s*else navigate\(to\.to, \{ replace: true \}\);/,
    "the climb is the shell's back(), not its Esc handler: a field the screen being prepared took is not left first, which would eat the press");
  assert.ok(!/gaSwitchCancel\(/.test(src), 'GaScreens decides by gaSwitchEsc alone');
  const keys = noComments(client('components/general-accounting/shell/ShellKeys.jsx'));
  assert.match(keys, /navigate\(target, \{ replace: replace \|\| gaEntryReplacesSwitch\(gaWaitingSwitch\(\), stepsRef\.current, target\), state: replace \? gaOpenState\(state\) : state \}\);/,
    'a screen opened in place of the page on show (Switch To) says so in its state (review M1)');
});

// Re-review N1: a switch remembers whether a push made it — a click, or a key that opened a screen. Only such a switch is the page on
// show's to cancel with Esc: a move back (Esc itself, the browser's Back or Forward, a drill-path step) or the shell's step up to a
// parent (a replace) has already left that page, and Esc must keep going. A clicked screen that redirects as it is prepared (a voucher
// by its address, to the Day Book, with replace) is still the click's switch; a move within the screen being prepared keeps it as it was.
// Switch To (Ctrl+G) opens the screen the person chose in place of the page on show, with replace, and says so in the navigation's state
// (gaOpenState): it is a push for this rule, so Esc cancels it (review M1).
test('a switch remembers whether a push made it: a click or a key, Switch To included, not a move back or the shell\'s replace; a redirect of a clicked screen still is (re-review N1; review M1)', () => {
  const after = (list, loc, id, how) => gaScreensAfter(list, loc, { id, now: id * 10, mark: id, nav: how });
  const incoming = list => list.find(s => s.role === 'incoming');
  const page = step([], at('/banking', 'b1'), 1);
  assert.equal(incoming(after(page, at('/receivables', 'r2'), 2, 'PUSH')).push, true, 'a click, or a key that opened a screen');
  assert.equal(incoming(after(page, at('/receivables', 'r2'), 2, 'POP')).push, false, "Esc's step back, the browser's Back or Forward, a drill-path step");
  assert.equal(incoming(after(page, at('', 'g2'), 2, 'REPLACE')).push, false, "the shell's step up to a parent; Save to the Day Book");
  const popped = after(page, at('/receivables', 'r2'), 2, 'POP');
  assert.equal(incoming(after(popped, at('/payables', 'p3'), 3, 'PUSH')).push, true, 'a click while a move back waits: latest wins, a push');
  const clicked = after(page, at('/receivables', 'r2'), 2, 'PUSH');
  assert.equal(incoming(after(clicked, at('/payables', 'p3'), 3, 'POP')).push, false, 'a move back while a click waits: not');
  const voucher = after(page, at('/vouchers/42', 'o2'), 2, 'PUSH');
  const dayBook = after(voucher, at('/vouchers', 'o2r', '?voucher=42'), 3, 'REPLACE');
  assert.deepEqual([incoming(dayBook).location.pathname, incoming(dayBook).push], [GA('/vouchers'), true], "a clicked voucher's redirect to the Day Book: still the click's");
  assert.equal(incoming(after(popped, at('/vouchers', 'o3'), 3, 'REPLACE')).push, false, "a redirect of a move back's screen: still not");
  const moved = after(clicked, at('/receivables', 'r2', '?tab=ageing'), 3, 'REPLACE');
  assert.deepEqual([incoming(moved).id, incoming(moved).push], [2, true], 'a move within the screen being prepared: the same switch');
  assert.ok(!('push' in page[0]), 'the screen on show carries nothing of it');
  const switchTo = { ...at('/receivables', 'r2'), state: gaOpenState() };
  assert.equal(incoming(after(page, switchTo, 2, 'REPLACE')).push, true, 'Switch To: the screen chosen, in place of the page on show');
  assert.equal(incoming(after(page, { ...at('/receivables', 'r2'), state: { gaFocus: 'attention' } }, 2, 'REPLACE')).push, false, 'a replace with some other state: not');
  assert.deepEqual(gaOpenState({ gaFocus: 'attention', at: 5 }), { gaFocus: 'attention', at: 5, gaOpened: true }, 'what the caller gave is kept');
  assert.deepEqual(gaOpenState(undefined), { gaOpened: true });
});

// Re-review N1 and N2: Esc while a switch waits with a page on show. A push's switch is cancelled, as F4: back to the page on show, or
// its address in place of the screen being prepared. Any other is not: Esc keeps going back as the shell's own Esc does from the screen
// being prepared ({ climb: true }: the shell's back(), one step back through the visit, or with none behind the screen's parent in its
// place, exactly what Esc would do there once the swap is done), so a quick Esc, Esc climbs two levels as in Tally instead of undoing the
// first and writing the page on show over the entry it reached. Where the climb goes is the drill path's to keep right (gaStepsAfter).
test("Esc while a switch waits: a push's switch is cancelled; any other keeps going back as the shell's Esc does from the screen being prepared (re-review N1, N2)", () => {
  const V = { pathname: GA('/vouchers'), search: '', key: 'v2' };
  const steps = keys => keys.map(key => ({ key, path: `/${key}` }));
  assert.deepEqual(gaSwitchEsc({ shown: V, push: false }, steps(['g0', 'r1'])), { climb: true }, 'Gateway → Receivables → Vouchers, Esc: Esc again climbs on, it does not undo the first');
  assert.deepEqual(gaSwitchEsc({ shown: V, push: false }, steps(['v2', 'r1'])), { climb: true }, 'after a reload on Vouchers, Back: never one step back to before Receivables');
  assert.deepEqual(gaSwitchEsc({ shown: V, push: true }, steps(['g0', 'v2', 'r3'])), { back: -1 }, 'a click: back to the page on show');
  assert.deepEqual(gaSwitchEsc({ shown: V, push: true }, steps(['g0', 'r1', 'b3'])), { to: GA('/vouchers'), replace: true },
    "a click made while a move back waited: the page on show's address in place of the clicked screen");
  assert.deepEqual(gaSwitchEsc({ shown: null, push: true }, steps(['r1'])), { climb: true }, "nothing on show (the module's first hold): the shell's own Esc");
  assert.deepEqual(gaSwitchEsc(null, steps(['r1'])), { climb: true });
});

// Re-review N3: voucher entry opened while a switch waits takes the place of the screen being prepared only when a push made that
// switch (F3's case: a click, then F8). In a switch a move back made, the steps may point the wrong way (after a reload) or count a
// Forward as one step back: the form is pushed, so no entry the person had seen is overwritten.
test("voucher entry takes the place of only a push's screen; in a hold a move back made it is pushed, whatever the steps say (re-review N3)", () => {
  const R = { pathname: GA('/receivables'), search: '', key: 'r1' };
  const V = { pathname: GA('/vouchers'), search: '', key: 'v2' };
  const steps = keys => keys.map(key => ({ key, path: `/${key}` }));
  const entry = GA('/vouchers/new/sales');
  assert.equal(gaEntryReplacesSwitch({ shown: R, push: true }, steps(['r1', 'v2']), entry), true, 'a click, then F8: as F3');
  assert.equal(gaEntryReplacesSwitch({ shown: V, push: false }, steps(['v2', 'r1']), entry), false, 'after a reload on Vouchers, Back, then F8 (N3 i)');
  assert.equal(gaEntryReplacesSwitch({ shown: R, push: false }, steps(['g0', 'r1', 'v2']), entry), false, 'Forward, then F8 (N3 ii)');
  assert.equal(gaEntryReplacesSwitch({ shown: R }, steps(['r1', 'v2']), entry), false, 'a waiting state that does not say: not a push');
});

// Re-review N2, at its root: the drill path (ShellKeys) added an entry that Back or Forward reached and the visit never held at the
// end, as if it were a step forward. After a reload on Vouchers (the visit then holds Vouchers alone), Back to Receivables gave
// [Vouchers, Receivables] for a history that runs Receivables, Vouchers; Esc on Receivables then went one entry back, out of the module,
// where it goes up a level. Such an entry now takes its place by React Router's own number for it (the idx it keeps in each entry's
// history state). A number that is not whole places nothing — a page that once wrote the history state itself left React Router
// numbering every later entry NaN (review I1) — and the entry goes at the end, as before. A push of the entry the steps already end with
// is the same entry, its effect run twice (React's StrictMode in development): nothing is added.
test("the drill path places an entry Back or Forward reaches that the visit never held by its position in the history, never as a step forward; a position that is not a whole number places nothing (re-review N2; review I1)", () => {
  const e = (key, idx) => ({ key, path: `/${key}`, idx });
  const keys = list => list.map(x => x.key);
  assert.deepEqual(keys(gaStepsAfter([], e('v2', 2), 'POP')), ['v2'], 'the first step, however the module was reached');
  assert.deepEqual(keys(gaStepsAfter([e('g0', 0)], e('r1', 1), 'PUSH')), ['g0', 'r1'], 'a push adds one');
  assert.deepEqual(keys(gaStepsAfter([e('g0', 0), e('r1', 1)], e('x1', 1), 'REPLACE')), ['g0', 'x1'], 'a replace swaps the last');
  assert.deepEqual(keys(gaStepsAfter([e('g0', 0), e('r1', 1), e('v2', 2)], e('r1', 1), 'POP')), ['g0', 'r1'], 'Back to a step held: the steps after it go');
  assert.deepEqual(keys(gaStepsAfter([e('v2', 2)], e('r1', 1), 'POP')), ['r1'], 'after a reload on Vouchers, Back to Receivables: Receivables alone, so Esc goes up a level');
  assert.deepEqual(keys(gaStepsAfter([e('g0', 0), e('r1', 1)], e('v2', 2), 'POP')), ['g0', 'r1', 'v2'], 'Forward to an entry Back dropped: after the last');
  assert.deepEqual(keys(gaStepsAfter([e('g0', 0), e('v2', 2)], e('r1', 1), 'POP')), ['g0', 'r1'], 'an entry between two steps: after the steps before it');
  assert.deepEqual(keys(gaStepsAfter([e('v2', 2)], e('r1', undefined), 'POP')), ['v2', 'r1'], 'no index (an entry the router did not make): at the end, as before');
  assert.deepEqual(keys(gaStepsAfter([e('v2', null)], e('r1', 1), 'POP')), ['v2', 'r1']);
  assert.deepEqual(keys(gaStepsAfter([e('g0', NaN), e('r1', NaN)], e('v2', NaN), 'POP')), ['g0', 'r1', 'v2'], 'NaN (React Router after a page wrote the history state): Forward stays a step forward');
  assert.deepEqual(keys(gaStepsAfter([e('g0', 0), e('r1', 1)], e('v2', NaN), 'POP')), ['g0', 'r1', 'v2']);
  assert.deepEqual(keys(gaStepsAfter([e('v2', 2)], e('r1', -1), 'POP')), ['v2', 'r1'], 'no position (-1): at the end');
  assert.deepEqual(keys(gaStepsAfter([e('v2', 2)], e('r1', 1.5), 'POP')), ['v2', 'r1']);
  assert.deepEqual(keys(gaStepsAfter([e('g0', 0)], e('g0', 0), 'PUSH')), ['g0'], 'the same entry pushed again (an effect run twice): one step');
  assert.deepEqual(keys(gaStepsAfter([e('g51', 51), e('r52', 52)], e('v53', 53), 'POP')), ['g51', 'r52', 'v53'],
    "past the browser's 50-entry cap React Router's count keeps going up, so Forward stays a step forward (review R1)");
  const held = [e('g0', 0)];
  gaStepsAfter(held, e('r1', 1), 'PUSH');
  assert.deepEqual(keys(held), ['g0'], 'never changes the steps it is given');
});

test("ShellKeys keeps the drill path by gaStepsAfter, each step with React Router's own number for its history entry, never the browser's shifting position (re-review N2; review I1, R1)", () => {
  const keys = noComments(client('components/general-accounting/shell/ShellKeys.jsx'));
  assert.match(keys, /import \{ GA_BASE, gaParentPath, gaRouteOf, gaStepsAfter \} from '\.\.\/\.\.\/\.\.\/lib\/general-accounting\/nav\.js';/);
  assert.match(keys, /const historyIndex = \(\) => \(typeof window === 'undefined' \? undefined : window\.history\.state\?\.idx\);/,
    "React Router's count, which only goes up, past the browser's cap on a tab's history too");
  assert.ok(!/navigation\.currentEntry|window\.navigation/.test(keys),
    "not the Navigation API's index: a position in a list the browser caps at 50 entries, which every entry after the cap shares and every older one shifts by (review R1)");
  assert.match(keys, /const entry = \{ key: location\.key, path: `\$\{location\.pathname\}\$\{location\.search\}`, idx: historyIndex\(\) \};\s*const s = gaStepsAfter\(stepsRef\.current, entry, navType\);\s*stepsRef\.current = s;\s*setSteps\(s\);/);
  const palette = noComments(client('components/general-accounting/shell/CommandPalette.jsx'));
  assert.match(palette, /else if \(row\.link\) navigate\(row\.link, \{ replace, state: replace \? gaOpenState\(\) : undefined \}\);/,
    "Switch To's other door (a record found by the palette) says the same as the shell's open() (review M1)");
});

// Review I1, at its source: Masters' tab switch, Shade Cards' "Show all" and the Enquiry desk's return from Gmail wrote the browser's
// history record themselves ({} or null), wiping React Router's own (its key and its number for the entry). React Router numbers each
// push from the current entry's number, so every entry after one of them in that tab was NaN, or numbered afresh, and the drill path
// could not place by it. Every raw write keeps React Router's record now, and must go on doing so.
// What the scan flags (review T1), comments left out: every replaceState / pushState that is not exactly
// window.history.<name>(window.history.state, …), so a write through a variable, bracket access, .call or destructuring is caught too;
// and every fragment move (an assignment to location.hash, a link to "#…"), which adds an entry with no record at all.
function historyWrites(src) {
  const code = noComments(src);
  const bad = [];
  for (const m of code.matchAll(/replaceState|pushState/g)) {
    const before = code.slice(Math.max(0, m.index - 'window.history.'.length), m.index);
    const after = code.slice(m.index + m[0].length);
    if (before === 'window.history.' && /^\(\s*window\.history\.state\s*,/.test(after)) continue;
    bad.push(code.slice(Math.max(0, m.index - 20), m.index + 40).replace(/\s+/g, ' '));
  }
  for (const m of code.matchAll(/location\.hash\s*=(?!=)|href\s*=\s*["'`{]*#/g)) bad.push(code.slice(m.index, m.index + 40).replace(/\s+/g, ' '));
  return bad;
}

test("no page writes the browser's history record without React Router's own: every raw replaceState / pushState keeps window.history.state, and nothing moves to a fragment (review I1, R1, T1)", () => {
  for (const bad of [
    "window.history.replaceState({}, '', u);",
    "window.history.replaceState(null, '', u);",
    "const h = window.history; h.replaceState({}, '', u);",
    "window.history['pushState']({}, '', u);",
    "history.pushState.call(history, null, '', u);",
    'const { replaceState } = window.history;',
    "location.hash = 'top';",
    '<a href="#top">Top</a>',
  ]) assert.equal(historyWrites(bad).length, 1, `flags: ${bad}`);
  assert.deepEqual(historyWrites("window.history.replaceState(window.history.state, '', u);\nwindow.history.pushState(\n  window.history.state,\n  '', u);"), [],
    'the form that keeps the record passes, on one line or over several');
  assert.deepEqual(historyWrites("// window.history.replaceState({}, '', u) was the old way\nconst t = location.hash === '#x';"), [], 'a comment, or reading the fragment, is no write');
  const root = new URL('../../client/src/', import.meta.url);
  const files = readdirSync(root, { recursive: true }).filter(f => /\.(js|jsx)$/.test(f));
  assert.ok(files.length > 100, 'the client source was read');
  const bad = [];
  for (const f of files) for (const hit of historyWrites(readFileSync(new URL(f, root), 'utf8'))) bad.push(`${f}: …${hit}…`);
  assert.deepEqual(bad, [], "a history write that drops React Router's record, or a fragment move");
});

test('keys and dialogs follow their screen', () => {
  const hk = noComments(client('lib/general-accounting/hotkeys.js'));
  assert.match(hk, /import \{ GaScreenContext \} from '\.\/screenContext\.js';/);
  assert.match(hk, /const screen = useContext\(GaScreenContext\);/);
  assert.match(hk, /screen: screen \? screen\.roleRef : null/);
  assert.match(hk, /const entryLive = e => !e\.screen \|\| gaScreenKeysLive\(e\.screen\.current\);/);
  // Final review F3: what fires and what is drawn part while a switch waits. The press and find (and gaRunBinding through it) walk the
  // registrations that fire; the sheet and a scope's bindings (the key bar, the action rail) walk the live ones, so neither changes
  // what it draws during a hold.
  assert.match(hk, /const entryFires = e => !e\.screen \|\| gaScreenKeysFire\(e\.screen\.current, waiting != null\);/);
  assert.equal((hk.match(/if \(!entryFires\(live\[i\]\)\) continue;/g) || []).length, 2, 'two walks fire: the press and find');
  assert.equal((hk.match(/if \(!entryLive\(live\[i\]\)\) continue;/g) || []).length, 2, 'two walks draw: the sheet and the scope');
  for (const [name, gate] of [['function onKeyDown(', 'entryFires'], ['export function gaFindBinding(', 'entryFires'], ['export function gaActiveBindings(', 'entryLive'], ['export function gaScopeBindings(', 'entryLive']]) {
    const at = hk.indexOf(name);
    const body = hk.slice(at, hk.indexOf('\n}\n', at));
    assert.ok(at >= 0 && body.includes(`if (!${gate}(live[i])) continue;`), `${name} walks by ${gate}`);
  }
  assert.match(hk, /export function gaRunBinding\(key, options\) \{\s*const found = gaFindBinding\(key, options\);/, 'gaRunBinding runs what find finds');
  assert.match(hk, /export function gaSwitchWaits\(state\) \{/);
  assert.match(hk, /export function gaWaitingSwitch\(\) \{/);
  for (const f of ['components/general-accounting/shell/GaDialog.jsx', 'components/general-accounting/shell/Drawer.jsx']) {
    const src = noComments(client(f));
    assert.match(src, /const \{ role \} = useGaScreen\(\);/, f);
    assert.match(src, /const shown = open && gaScreenShowsDialogs\(role\);/, f);
    assert.ok(!/if \(!open\)/.test(src), `${f} decides on shown, not open`);
  }
});

test('GaScreens: the page on show stays until the next is ready, which is prepared unseen and unclickable', () => {
  const src = noComments(client('components/general-accounting/shell/GaScreens.jsx'));
  for (const name of ['gaScreensAfter(', 'gaScreensSwapped(', 'gaSwitchReady(', 'requestMark()', 'requestsPendingAfter(', 'onRequestActivity(',
    'gaCodeLoading()', 'onGaCodeChange(', '<GaScreenContext.Provider', 'window.scrollTo(0, 0)']) assert.ok(src.includes(name), name);
  assert.match(src, /<GaNav path=\{gaBarPath\(list\)\} \/>/);
  assert.match(src, /'pointer-events-none absolute inset-x-0 top-0 opacity-0'/, 'prepared: unseen, unclickable, over the page on show');
  assert.ok(!/aria-hidden/.test(src), 'ruling P1: a prepared page that takes the cursor must keep it');
  assert.match(src, /role === GA_SCREEN_OVER \? 'hidden'/, "voucher entry's page part is not drawn over a page");
  assert.match(src, /if \(role === GA_SCREEN_SHOWN\) return fade \? 'animate-gaAppear' : undefined;/, "the swap's appear is General Accounting's own (final review F1)");
  assert.ok(!/animate-fadeIn/.test(src), "never the shared fade from 0, whose first frame after the swap is an empty page area");
  assert.match(src, /no-print fixed inset-x-0 top-0 z-40 h-\[2px\]/, 'the line runs along the top of the window');
  const shell = noComments(client('pages/general-accounting/GeneralAccounting.jsx'));
  assert.match(shell, /<GaScreens key=\{book\.id\} routes=\{routesFor\} \/>/);
  assert.match(shell, /<Routes location=\{location\}>/);
});

// Final review F1: the swap commit removes the page on show and starts the new one's appear in the same frame, so an appear from
// opacity 0 painted at least one empty page area at every swap. The new page starts at 0.6 instead, opacity only (ruling P2: a
// transform on the page would move its fixed key bar), on the app's ease, within spec §10's 120–200 ms. The shared fade, which
// dialogs and drawers use, is not touched.
test("the swap's appear: General Accounting's own keyframe, opacity only, from 0.6, ≤ 200 ms on the app's ease; the shared fade untouched (final review F1)", async () => {
  const { default: config } = await import('../../client/tailwind.config.js');
  const { keyframes, animation } = config.theme.extend;
  assert.deepEqual(keyframes.gaAppear, { from: { opacity: 0.6 }, to: { opacity: 1 } }, 'opacity only, and never under 0.5');
  for (const frame of Object.values(keyframes.gaAppear)) assert.deepEqual(Object.keys(frame), ['opacity'], 'no transform, no filter: ruling P2');
  const m = /^gaAppear (\d*\.?\d+)(m?s) (cubic-bezier\([^)]*\))$/.exec(animation.gaAppear);
  assert.ok(m, animation.gaAppear);
  const ms = Number(m[1]) * (m[2] === 's' ? 1000 : 1);
  assert.ok(ms >= 100 && ms <= 200, `the appear lasts ${ms} ms`);
  assert.equal(m[3].replace(/\s/g, ''), 'cubic-bezier(0.32,0.72,0,1)', "the app's ease");
  assert.deepEqual(keyframes.fadeIn, { from: { opacity: 0 }, to: { opacity: 1 } }, 'the shared fade is as it was');
  assert.equal(animation.fadeIn, 'fadeIn .18s cubic-bezier(0.32,0.72,0,1)');
});

test("GaScreens: the module's first screen is prepared like a switch, with the shell's Loading… in the page's place until its swap", () => {
  const src = noComments(client('components/general-accounting/shell/GaScreens.jsx'));
  assert.match(src, /const \[list, setList\] = useState\(\(\) => gaScreensFirst\(location, \{ id: nextId\(\), now: performance\.now\(\), mark: requestMark\(\) \}\)\);/,
    'the initial list comes from the first-screen rule: the screen is prepared, its wait starting at the mount');
  assert.ok(!src.includes('gaScreensAfter([]'), 'never the empty-list rule, which shows a screen at once');
  assert.match(src, /import Loading from '\.\/Loading\.jsx';/, "the shell's own Loading…");
  assert.match(src, /const nothingShown = list\.every\(s => s\.role === GA_SCREEN_INCOMING\);/, 'nothing on show: no shown, under or over item');
  assert.match(src, /<div className="relative">\s*\{nothingShown && <Loading \/>\}\s*\{list\.map\(item => <Screen key=\{item\.id\}/,
    "Loading… in the stack's flow, under the screen being prepared, and gone in the swap's own commit");
});

test("GaScreens: Back and Forward never scroll the page on show during a hold — the browser's own scroll restoring is off while the screens are mounted, and put back when they go", () => {
  const src = noComments(client('components/general-accounting/shell/GaScreens.jsx'));
  const on = src.indexOf("window.history.scrollRestoration = 'manual';");
  assert.ok(on >= 0, "history.scrollRestoration is 'manual' while the screens are mounted");
  const effect = src.slice(src.lastIndexOf('useEffect(() => {', on), src.indexOf('}, []);', on) + '}, []);'.length);
  assert.match(effect, /^useEffect\(\(\) => \{\s*const before = window\.history\.scrollRestoration;\s*window\.history\.scrollRestoration = 'manual';/,
    'the setting found is read before it is changed');
  assert.match(effect, /return \(\) => \{ window\.history\.scrollRestoration = before === 'manual' \? 'auto' : before; \};\s*\}, \[\]\);$/,
    "put back when the screens unmount, once per mount; a 'manual' found is this module's own, left on an entry it made, so other modules get 'auto'");
  assert.ok(src.includes('if (swappedId != null && window.scrollY > 0) window.scrollTo(0, 0);'), 'the swap still takes the window to the top (spec §8.3)');
});

// Final review F2: a screen being prepared is laid over the page on show and can lengthen the document; with classic scrollbars (a
// Windows PC, a Mac with a mouse) the window then gains its scrollbar as a hold starts, narrows by its width, and the page on show
// moves sideways (and back on a cancel; over the first hold's "Loading…" too). The window keeps the scrollbar's room for as long as
// the screens are mounted, set before the first paint, and the inline value found is put back when they go, so other modules are as
// they were.
test("GaScreens: with classic scrollbars nothing moves sideways as a hold starts — the window keeps its scrollbar's room while the screens are mounted, and the value found is put back when they go (final review F2)", () => {
  const src = noComments(client('components/general-accounting/shell/GaScreens.jsx'));
  const on = src.indexOf("root.style.scrollbarGutter = 'stable';");
  assert.ok(on >= 0, "scrollbar-gutter: stable on <html> while the screens are mounted");
  const effect = src.slice(src.lastIndexOf('useLayoutEffect(() => {', on), src.indexOf('}, []);', on) + '}, []);'.length);
  assert.match(effect, /^useLayoutEffect\(\(\) => \{\s*const root = document\.documentElement;\s*const before = root\.style\.scrollbarGutter;\s*root\.style\.scrollbarGutter = 'stable';\s*return \(\) => \{ root\.style\.scrollbarGutter = before; \};\s*\}, \[\]\);$/,
    'a layout effect, so the room is kept before the screens first paint; the inline value found is read first and put back on unmount, once per mount');
});

test('GaScreens: the list of screens changes only while GaScreens renders; readiness is a signal the render acts on, so a router move in another React lane can never be undone by a swap', () => {
  const src = noComments(client('components/general-accounting/shell/GaScreens.jsx'));
  const start = src.indexOf('if (seen !== location.key) {');
  const end = src.indexOf('const incomingId = ', start);
  assert.ok(start >= 0 && end > start, 'the render-phase block, before incomingId');
  const calls = [...src.matchAll(/setList\(/g)].map(m => m.index);
  assert.equal(calls.length, 2, 'two setList calls: the router move and the swap');
  assert.ok(calls.every(i => i > start && i < end), 'setList is called only in the render-phase block, never from an effect, a timer or an event');
  assert.match(src.slice(start, end), /\} else if \(incoming && readyId === incoming\.id\) \{\s*setList\(gaScreensSwapped\(list\)\);\s*\}/,
    'the swap happens in render, and only while the ready id still names the screen being prepared');
  assert.match(src, /const \[readyId, setReadyId\] = useState\(null\);/);
  assert.match(src, /done = true;\s*clearTimeout\(timer\);\s*setReadyId\(id\);\s*return;/, 'readiness only signals which screen is ready');
});

test('gaLoadAhead starts every load once, and one that fails or throws stops none of the others', async () => {
  const calls = [];
  const ok = name => () => { calls.push(name); return Promise.resolve({}); };
  const started = gaLoadAhead([ok('a'), () => { calls.push('b'); return Promise.reject(new Error('404')); },
    () => { calls.push('c'); throw new Error('at once'); }, ok('d')]);
  assert.equal(started, 4);
  assert.deepEqual(calls, ['a', 'b', 'c', 'd']);
  await new Promise(r => setTimeout(r, 0));
});

test('the shell loads the pages, voucher entry and the voucher forms ahead once, as the module opens, and nowhere else', () => {
  const shell = noComments(client('pages/general-accounting/GeneralAccounting.jsx'));
  // Final review F7: voucher entry's own code too, so the first voucher key of a session does not wait a round trip with nothing to
  // show. One loader, named once: the route draws it through gaLazy, the preload calls it raw (ruling R8: a preload is never counted).
  assert.match(shell, /const loadVoucherEntry = \(\) => import\('\.\.\/\.\.\/components\/general-accounting\/shell\/VoucherEntry\.jsx'\);/);
  assert.match(shell, /const VoucherEntry = gaLazy\(loadVoucherEntry\);/);
  assert.match(shell, /gaLoadAhead\(\[\.\.\.Object\.values\(PAGE_FILES\), loadVoucherEntry, \.\.\.Object\.values\(GA_VOUCHER_FORM_LOADERS\)\]\)/);
  assert.equal((shell.match(/VoucherEntry\.jsx/g) || []).length, 1, 'the loader is named once');
  assert.equal((shell.match(/gaLoadAhead\(/g) || []).length, 1);
  assert.ok(!/requestIdleCallback/.test(shell), 'never later, in the background');
  const nav = noComments(client('components/general-accounting/GaNav.jsx'));
  // GaNav's More menu moves its own cursor on hover (onMouseEnter={() => setAt(i)}); that is the only hover handler, and it loads nothing.
  assert.ok(!/onPointerEnter|gaLoadAhead|import\(|PAGE_FILES|GA_VOUCHER_FORM_LOADERS/.test(nav), 'no loading on hover');
  assert.deepEqual(nav.match(/onMouseEnter=\{[^}]*\}\}?/g), ['onMouseEnter={() => setAt(i)}'], 'the only hover handler moves the menu cursor');
  assert.match(noComments(client('components/general-accounting/shell/VoucherEntry.jsx')), /GA_VOUCHER_FORM_LOADERS\[/);
});
