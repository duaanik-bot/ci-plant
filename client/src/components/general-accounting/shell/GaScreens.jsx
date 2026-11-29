// GaScreens: General Accounting's screens and the switch between them, hold then swap (design 2026-11-24 §8.3). The shell draws it
// once, under the module header, keyed by the book, so a new book draws every screen afresh:
//
//   <GaScreens key={book.id} routes={routesFor} />      routes(location) is the shell's route list drawn at that location
//
// It draws the module's bar (GaNav), the progress line, then the screens it keeps alive, each in a frame of its own keyed by its id,
// so React never draws one again when its role changes. lib/general-accounting/screens.js decides the list as the router moves
// (gaScreensAfter): usually one screen, the one on show; while a switch waits, also the next one; while voucher entry is open over a
// page, that page and voucher entry. By role:
//
//   shown     the screen on show, in the page's flow. It wears the appear once, as a switch swaps it in: animate-gaAppear, opacity
//             only (ruling P2) from 0.6 to 1 over 120 ms, so the frame that takes the old page away already shows the new one
//             (final review F1; the shared animate-fadeIn starts from 0).
//   incoming  the next screen, drawn at once at its own location and prepared over the one on show: laid over it, transparent and
//             not clickable, but in the document, so a screen that puts the cursor in its first field does so now and typing
//             straight after a click lands in it (ruling P1: nothing more hides it). Its keys are off and its dialogs wait
//             (GaScreenContext, read by hotkeys.js, GaDialog and Drawer) until it is shown.
//   under     the page voucher entry was opened over: left exactly as it was, at the same scroll, its keys off.
//   over      voucher entry: its page part is not drawn, only its form, a dialog portalled to <body>.
//
// A switch waits until the next screen is ready (gaSwitchReady): its code is in (it rendered without suspending), no code of
// General Accounting is still loading (Reports' bodies, voucher entry's forms: gaLazy), and every request of General Accounting's own
// (/general-accounting/…: the rest of the ERP's traffic is not waited for) started since the switch began has settled with nothing
// new for GA_SWITCH_QUIET_MS; after GA_SWITCH_CAP_MS the figures are no longer waited for, the code always is. Those requests, code
// loads and code arrivals all count as activity (ruling R5: a body's code is counted in before React draws the body, which only then
// asks for its figures). Then, in one commit, the screen on show goes and the next one is shown, the same
// instance, not drawn again nor fetched again; the window goes to the top if it was not there. A click while a switch waits
// replaces the waiting screen (latest wins); a click back to the screen on show cancels it.
//
// The first screen, the one GaScreens starts with as it mounts (the module opened from the sidebar, a reload, a bookmark; a new book),
// is held the same way (gaScreensFirst): prepared unseen, with the shell's "Loading…" in the page's place until it is ready, then
// swapped in whole, so a screen opened directly never fills in on screen either. A click during that first wait, or the first screen
// redirecting as it mounts (a voucher by its address, the Gateway's ?voucher= link), prepares the new location in its place. Voucher
// entry reached directly is drawn at once, as today (ruling P3).
//
// The progress line: once a switch has waited GA_SWITCH_LINE_MS, a 2 px systemBlue line along the top edge of the window, above
// the app's top bar, so it shows however far the page is scrolled. It runs towards 85 % over the cap, then fills and fades at the
// swap (a line that ran for less than LINE_SHORT_MS goes with the swap instead). Hidden on paper.
import { Suspense, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import GaNav from '../GaNav.jsx';
import Loading from './Loading.jsx';
import { useGaShell } from './context.js';
import { onRequestActivity, requestMark, requestsPendingAfter } from '../../../lib/requestWatch.js';
import { gaCodeLoading, onGaCodeChange } from '../../../lib/general-accounting/codeWatch.js';
import { gaBindingsChanged, gaOverlayOpen, gaSwitchWaits, useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { GaScreenContext } from '../../../lib/general-accounting/screenContext.js';
import {
  GA_SCREEN_INCOMING, GA_SCREEN_OVER, GA_SCREEN_SHOWN, GA_SWITCH_CAP_MS, GA_SWITCH_LINE_MS, GA_SWITCH_QUIET_MS,
  gaBarPath, gaOwnRequest, gaScreensAfter, gaScreensFirst, gaScreensSwapped, gaSwitchActivity, gaSwitchEsc, gaSwitchReady,
} from '../../../lib/general-accounting/screens.js';

// A screen's id, unique for the life of the page.
let lastId = 0;
const nextId = () => { lastId += 1; return lastId; };

// A screen's frame class, by its role. The page under voucher entry has none: it stays exactly as it was.
function frameClass(role, fade) {
  if (role === GA_SCREEN_INCOMING) return 'pointer-events-none absolute inset-x-0 top-0 opacity-0';
  if (role === GA_SCREEN_SHOWN) return fade ? 'animate-gaAppear' : undefined;
  return role === GA_SCREEN_OVER ? 'hidden' : undefined;
}

// Drawn after a screen's routes, inside the screen's Suspense: its effect runs only when nothing before it suspends any more, that is
// once the screen's code is in. It says so once.
function CodeReady({ onReady }) {
  const ready = useRef(onReady);
  ready.current = onReady;
  useEffect(() => { ready.current(); }, []);
  return null;
}

// One screen: its frame, its role for the keys and the dialogs inside it, and its routes at its own location. While it is shown its
// Suspense says "Loading…" before its code is in (voucher entry reached directly, the screen that replaces it at once: P3); prepared,
// under or over, it draws nothing in the meantime (a first screen being prepared has the shell's "Loading…" in its place, below).
// The role's ref is moved before any key can be pressed (a layout effect), and the key bar and the shortcut sheet are told, so they
// redraw on the swap itself (ruling R9).
const Screen = memo(function Screen({ item, routes, markCode }) {
  const { role } = item;
  const roleRef = useRef(role);
  const screen = useMemo(() => ({ role, roleRef }), [role]);
  useLayoutEffect(() => {
    if (roleRef.current === role) return;
    roleRef.current = role;
    gaBindingsChanged();
  }, [role]);
  return (
    <div className={frameClass(role, item.fade)}>
      <GaScreenContext.Provider value={screen}>
        <Suspense fallback={role === GA_SCREEN_SHOWN ? <Loading /> : null}>
          {routes(item.location)}
          <CodeReady onReady={() => markCode(item.id)} />
        </Suspense>
      </GaScreenContext.Provider>
    </div>
  );
});

// A line that has run for less than this when its wait ends goes with the swap, in the same frame: a sweep across the top after the
// page had already appeared would draw the eye to a switch that was all but instant.
const LINE_SHORT_MS = 120;

// The progress line. `waiting` is true while a switch has waited GA_SWITCH_LINE_MS and is still waiting. The bar is drawn empty
// first and laid out, so its run to 85 % is a transition. When the wait ends it fills and fades, then goes; a run shorter than
// LINE_SHORT_MS simply goes. Every move is decided before the browser paints (layout effects), so the line never trails the swap.
function SwitchLine({ waiting }) {
  const [phase, setPhase] = useState(null); // null: not drawn · 'from': drawn empty · 'run': running to 85 % · 'end': full, fading
  const bar = useRef(null);
  const ranAt = useRef(0);
  useLayoutEffect(() => {
    if (waiting) {
      if (phase === null || phase === 'end') setPhase('from');
      else if (phase === 'from') {
        if (bar.current) bar.current.getBoundingClientRect();
        ranAt.current = performance.now();
        setPhase('run');
      }
    } else if (phase === 'from') setPhase(null);
    else if (phase === 'run') setPhase(performance.now() - ranAt.current < LINE_SHORT_MS ? null : 'end');
  }, [waiting, phase]);
  useEffect(() => {
    if (phase !== 'end') return undefined;
    const t = setTimeout(() => setPhase(null), 340);
    return () => clearTimeout(t);
  }, [phase]);
  if (!phase) return null;
  const style = phase === 'from' ? { width: '0%', transition: 'none' }
    : phase === 'run' ? { width: '85%', transition: `width ${GA_SWITCH_CAP_MS}ms cubic-bezier(0.32, 0.72, 0, 1)` }
      : { width: '100%', opacity: 0, transition: 'width 150ms ease-out, opacity 200ms ease-out 100ms' };
  // data-ci-chrome: a fixed layer that is no dialog (reload-overlay-markers.test.js). As data-ci-overlay it would count as something
  // open, and the shell's keys (hotkeys.js gaOverlayOpen) would stand back for as long as a switch waits.
  return (
    <div data-ci-chrome className="no-print fixed inset-x-0 top-0 z-40 h-[2px] pointer-events-none">
      <div ref={bar} className="h-full bg-[#007AFF]" style={style} />
    </div>
  );
}

export default function GaScreens({ routes }) {
  const location = useLocation();
  const navType = useNavigationType();
  // The first screen is prepared, not shown (voucher entry reached directly excepted): its wait starts now, and so does the count of
  // the requests it waits for.
  const [list, setList] = useState(() => gaScreensFirst(location, { id: nextId(), now: performance.now(), mark: requestMark() }));
  const [seen, setSeen] = useState(location.key);
  // The screen the readiness effect last found ready, by id. A signal only: the render below acts on it.
  const [readyId, setReadyId] = useState(null);
  const incoming = list.find(s => s.role === GA_SCREEN_INCOMING) || null;
  // The list changes here and nowhere else, while GaScreens renders: when the router moved (in this same render, so the bar's
  // highlight moves with the click), or when the screen being prepared is the one found ready. A swap queued from a timer would sit
  // in another React lane than a click's router move, and React keeps a render-time result for a state only when nothing else is
  // queued for it: the list would be rebuilt from before the move and the abandoned screen swapped in. A ready id that no longer
  // names the screen being prepared (latest click wins, a cancel) changes nothing: ids are never reused.
  if (seen !== location.key) {
    setSeen(location.key);
    setList(gaScreensAfter(list, location, { id: nextId(), now: performance.now(), mark: requestMark(), nav: navType }));
  } else if (incoming && readyId === incoming.id) {
    setList(gaScreensSwapped(list));
  }

  const incomingId = incoming ? incoming.id : null;
  const shown = list.find(s => s.role === GA_SCREEN_SHOWN) || null;
  const swappedId = shown && shown.fade ? shown.id : null;
  // Nothing on show (no shown, under or over item) while the first screen is prepared: the shell's "Loading…" holds the page's place,
  // in the page's flow under the prepared screen, and goes in the swap's own commit.
  const nothingShown = list.every(s => s.role === GA_SCREEN_INCOMING);

  // When each screen's code came in (its CodeReady), by id; and the waiting switch's re-check, while one waits.
  const codeIn = useRef(new Map());
  const recheck = useRef(null);
  const markCode = useCallback(id => {
    codeIn.current.set(id, performance.now());
    if (recheck.current) recheck.current();
  }, []);
  useEffect(() => {
    for (const id of [...codeIn.current.keys()]) if (!list.some(s => s.id === id)) codeIn.current.delete(id);
  }, [list]);

  // Readiness, for as long as one screen is being prepared. It is checked on every request of General Accounting's own that starts or
  // settles after the switch's mark (gaSwitchActivity: the rest of the ERP's traffic, and a request already on its way when the switch
  // began, neither hold it nor restart its quiet period; final review F9), every code load that starts or ends, the screen's own code
  // arriving, and by a timer at the end of the quiet period and at the cap. Ready, it names the screen (readyId); the swap itself
  // happens in render, above.
  useEffect(() => {
    if (!incoming) return undefined;
    const { id, startedAt, mark } = incoming;
    let lastActivityAt = Math.max(startedAt, codeIn.current.get(id) ?? startedAt);
    let timer = null;
    let done = false;
    const check = () => {
      if (done) return;
      const now = performance.now();
      const pending = requestsPendingAfter(mark, gaOwnRequest);
      if (gaSwitchReady({ codeReady: codeIn.current.has(id), codeLoading: gaCodeLoading(), pending, startedAt, lastActivityAt, now })) {
        done = true;
        clearTimeout(timer);
        setReadyId(id);
        return;
      }
      // Wake at the cap, and at the end of the quiet period when nothing is on its way; anything else is woken by its own event.
      const wakes = [];
      if (now - startedAt < GA_SWITCH_CAP_MS) wakes.push(startedAt + GA_SWITCH_CAP_MS);
      if (pending === 0 && now - lastActivityAt < GA_SWITCH_QUIET_MS) wakes.push(lastActivityAt + GA_SWITCH_QUIET_MS);
      clearTimeout(timer);
      timer = wakes.length ? setTimeout(check, Math.min(...wakes) - now + 1) : null;
    };
    const active = () => { lastActivityAt = performance.now(); check(); };
    const offRequests = onRequestActivity(e => { if (gaSwitchActivity(e, mark)) active(); });
    const offCode = onGaCodeChange(active);
    recheck.current = active;
    check();
    return () => {
      done = true;
      clearTimeout(timer);
      offRequests();
      offCode();
      if (recheck.current === active) recheck.current = null;
    };
  }, [incomingId]); // eslint-disable-line react-hooks/exhaustive-deps

  // The line, once a switch has waited GA_SWITCH_LINE_MS; it stays through a click that replaces the waiting screen, and ends with
  // the wait.
  const [waitingLong, setWaitingLong] = useState(false);
  useEffect(() => {
    if (!incoming) { setWaitingLong(false); return undefined; }
    const t = setTimeout(() => setWaitingLong(true), Math.max(0, incoming.startedAt + GA_SWITCH_LINE_MS - performance.now()));
    return () => clearTimeout(t);
  }, [incomingId]); // eslint-disable-line react-hooks/exhaustive-deps

  // While a switch waits (final review F3, F4). The keyboard layer is told, in step with the commit that starts or ends the wait and
  // before any key can be pressed, with whether a push made the switch (screens.js gaScreensAfter): the page on show keeps its dialogs
  // and what its key bar draws, but none of its keys fire, so a key of its own cannot open something the swap would take away; the
  // shell's keys still do (F8 is voucher entry over the page on show). And Esc, whatever has the cursor (the screen being prepared may
  // have put it in its own field, which the shell's Esc would leave first, eating the press), is decided by gaSwitchEsc: a switch a
  // click or a key made is cancelled, back to the page on show's own history entry or its address in place of what was being prepared;
  // any other was made by a move back, and Esc keeps going back with the shell's own step (shell.back(): back through the visit, else
  // up a level), so Esc, Esc climbs as in Tally (re-review N1). Not in the module's first hold, which has nothing on show: Esc is the
  // shell's there, as ever. Nor while a dialog, a drawer or the More menu is open: their own Esc comes first. The binding has no label,
  // so nothing the sheet draws changes.
  const navigate = useNavigate();
  const shell = useGaShell();
  const shellRef = useRef(shell);
  shellRef.current = shell;
  const shownLocation = shown ? shown.location : null;
  const waiting = useRef(null);
  useLayoutEffect(() => {
    const state = incoming ? { shown: shownLocation, push: incoming.push === true } : null;
    waiting.current = state;
    gaSwitchWaits(state);
    return () => { waiting.current = null; gaSwitchWaits(null); };
  }, [incomingId, shownLocation]); // eslint-disable-line react-hooks/exhaustive-deps
  const onEsc = () => {
    const state = waiting.current;
    if (!state || !state.shown) return;
    const to = gaSwitchEsc(state, shellRef.current.steps);
    if (to.climb) shellRef.current.back();
    else if (to.back) navigate(to.back);
    else navigate(to.to, { replace: true });
  };
  useGaHotkeys([{ key: 'Esc', run: onEsc, inInputs: true, when: () => Boolean(waiting.current && waiting.current.shown) && !gaOverlayOpen() }], { scope: 'Switch' });

  // After a swap, the new screen starts at the top of the window, in the same frame.
  useLayoutEffect(() => {
    if (swappedId != null && window.scrollY > 0) window.scrollTo(0, 0);
    // The iPhone Duo scrolls the shell's column, never the window (index.css).
    const col = swappedId != null && document.querySelector('.ci-app-scroller');
    if (col && col.scrollTop > 0) col.scrollTop = 0;
  }, [swappedId]);

  // Back and Forward. The browser puts back the scroll of the history entry it returns to as soon as the router moves, which during a
  // hold is while the page being left is still on show: that page would jump. So while the screens are mounted the browser restores
  // nothing (the swap still takes the window to the top), and the setting found is put back when they go, so other modules keep the
  // browser's own restoring. The setting belongs to each history entry and is copied to every entry pushed after it: a 'manual' found
  // here is this module's own, left on an entry it made (Back into the module, a reload), and nothing else in the ERP turns restoring
  // off, so what goes back then is the browser's default, 'auto'.
  useEffect(() => {
    const before = window.history.scrollRestoration;
    window.history.scrollRestoration = 'manual';
    return () => { window.history.scrollRestoration = before === 'manual' ? 'auto' : before; };
  }, []);

  // Classic scrollbars (a Windows PC, a Mac with a mouse). A screen being prepared is laid over the page on show and can lengthen the
  // document, so the window would gain its scrollbar as a hold starts and narrow by its width: the page on show would move sideways,
  // and back on a cancel or at a swap to a short page. So while the screens are mounted the window keeps the scrollbar's room whether
  // or not it scrolls (final review F2), set before they first paint; the inline value found is put back when they go, so other
  // modules are as they were. Overlay scrollbars take no room, and nothing changes there.
  useLayoutEffect(() => {
    const root = document.documentElement;
    const before = root.style.scrollbarGutter;
    root.style.scrollbarGutter = 'stable';
    return () => { root.style.scrollbarGutter = before; };
  }, []);

  return (
    <>
      <GaNav path={gaBarPath(list)} />
      <SwitchLine waiting={waitingLong && incoming != null} />
      <div className="relative">
        {nothingShown && <Loading />}
        {list.map(item => <Screen key={item.id} item={item} routes={routes} markCode={markCode} />)}
      </div>
    </>
  );
}
