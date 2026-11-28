import { gaRouteOf } from './nav.js';

// The rules that decide which General Accounting screen is on show, which one is being prepared, and when voucher entry is drawn over
// a page. Pure: no React. A later task wires it in.

export const GA_SCREEN_SHOWN = 'shown';
export const GA_SCREEN_INCOMING = 'incoming';
export const GA_SCREEN_UNDER = 'under';
export const GA_SCREEN_OVER = 'over';

export const GA_SWITCH_QUIET_MS = 80;
export const GA_SWITCH_CAP_MS = 700;
export const GA_SWITCH_LINE_MS = 120;

const OVER_SCREEN = 'vouchers/new/:type';

export function gaScreenOf(pathname) {
  const route = gaRouteOf(pathname);
  return route ? route.path : '*';
}

export function gaSameScreen(a, b) {
  return gaScreenOf(a) === gaScreenOf(b);
}

export function gaIsOverScreen(pathname) {
  return gaScreenOf(pathname) === OVER_SCREEN;
}

const sameAs = (item, location) => gaSameScreen(item.location.pathname, location.pathname);

// The module's first screen (GaScreens mounts: the module opens, a reload, a bookmark, a book switch): prepared like a switch, with
// nothing on show until its swap, so a screen opened directly appears whole too (design 2026-11-24 G8). Voucher entry reached directly
// is shown at once, drawn as today (ruling P3). No item it returns carries `fade`.
export function gaScreensFirst(location, { id, now, mark }) {
  if (gaIsOverScreen(location.pathname)) return [{ id, location, role: GA_SCREEN_SHOWN }];
  return [{ id, location, role: GA_SCREEN_INCOMING, startedAt: now, mark }];
}

// An item as a move finds it: the swap's fade is worn once, so an item that has it is rebuilt without it; every other item is kept as
// it is, the same object, so the screen it draws is not drawn again (GaScreens' memo(Screen); final review F10).
function settled(item) {
  if (!('fade' in item)) return item;
  const { fade, ...rest } = item; // eslint-disable-line no-unused-vars
  return rest;
}

// A navigation's state saying the screen was opened by the person in place of the page on show (Switch To, Ctrl+G: "this screen is
// closed, not kept behind", so a replace): for the switch it is a push, and Esc cancels it (gaScreensAfter; review M1). What the caller
// gave is kept.
export function gaOpenState(state) {
  return { ...(state || {}), gaOpened: true };
}

// The list after the router moved to `location` (`nav`: how, React Router's navigation type). Never mutates `list`; no item it returns
// carries `fade`, and an item the move does not change is returned as it was given. A screen it starts preparing over the page on show
// carries `push`: whether a push made the switch — a click, or a key that opened a screen; or a replace that opened one in the page's
// place (Switch To: gaOpenState) or took the place of a push's screen as it was prepared (a clicked voucher redirecting to the Day Book).
// A move back (Esc's step, the browser's Back or Forward, a drill-path step) or another replace of the page's own entry (the shell's
// step up to a parent, Save to the Day Book) is not one: Esc keeps going back from it instead of cancelling it (gaSwitchEsc; re-review N1).
export function gaScreensAfter(list, location, { id, now, mark, nav }) {
  let items = (list || []).map(settled);
  if (items.length === 0) return [{ id, location, role: GA_SCREEN_SHOWN }];

  const incoming = items.find(s => s.role === GA_SCREEN_INCOMING);
  if (incoming) {
    if (sameAs(incoming, location)) return items.map(s => (s === incoming ? { ...s, location } : s));
    items = items.filter(s => s !== incoming);
    // It was the module's first screen, so nothing is on show yet (a click during that first hold, or the first screen redirecting
    // as it mounts: a voucher by its address, the Gateway's ?voucher= link): the new location is the first screen now. Voucher
    // entry (F4–F9 are the shell's keys, live during the hold) opens over the page being prepared, which stays, drawn under the
    // form, so Esc returns to that same page (rule 3) and Save switches away from it as an ordinary hold.
    if (items.length === 0) {
      if (gaIsOverScreen(location.pathname)) {
        return [{ id: incoming.id, location: incoming.location, role: GA_SCREEN_UNDER }, { id, location, role: GA_SCREEN_OVER }];
      }
      return gaScreensFirst(location, { id, now, mark });
    }
  }

  const over = items.find(s => s.role === GA_SCREEN_OVER);
  if (over) {
    const under = items.find(s => s.role === GA_SCREEN_UNDER);
    if (sameAs(over, location)) return items.map(s => (s === over ? { ...s, location } : s));
    items = items.filter(s => s !== over).map(s => (s === under ? { ...s, role: GA_SCREEN_SHOWN } : s));
    if (under && sameAs(under, location)) return items.map(s => (s === under || s.id === under.id ? { ...s, location } : s));
  }

  const shown = items.find(s => s.role === GA_SCREEN_SHOWN);
  if (!shown) return [{ id, location, role: GA_SCREEN_SHOWN }];
  if (sameAs(shown, location)) return items.map(s => (s === shown ? { ...s, location } : s));

  if (gaIsOverScreen(location.pathname)) {
    return [...items.map(s => (s === shown ? { ...s, role: GA_SCREEN_UNDER } : s)), { id, location, role: GA_SCREEN_OVER }];
  }
  if (gaIsOverScreen(shown.location.pathname)) return [{ id, location, role: GA_SCREEN_SHOWN }];
  const opened = Boolean(location.state && location.state.gaOpened === true);
  const push = nav === 'PUSH' || (nav === 'REPLACE' && (opened || Boolean(incoming && incoming.push)));
  return [...items, { id, location, role: GA_SCREEN_INCOMING, startedAt: now, mark, push }];
}

// The swap: the incoming becomes the screen on show, once, with the fade.
export function gaScreensSwapped(list) {
  const incoming = (list || []).find(s => s.role === GA_SCREEN_INCOMING);
  if (!incoming) return list;
  return [{ id: incoming.id, location: incoming.location, role: GA_SCREEN_SHOWN, fade: true }];
}

// The path the module's bar highlights.
export function gaBarPath(list) {
  const items = list || [];
  const over = items.find(s => s.role === GA_SCREEN_OVER);
  if (over) {
    const under = items.find(s => s.role === GA_SCREEN_UNDER);
    if (under) return under.location.pathname;
  }
  const incoming = items.find(s => s.role === GA_SCREEN_INCOMING);
  if (incoming) return incoming.location.pathname;
  const shown = items.find(s => s.role === GA_SCREEN_SHOWN);
  return shown ? shown.location.pathname : null;
}

// Whether a request is one of General Accounting's own (its URL as api.js was given it: /general-accounting, /general-accounting/…,
// /general-accounting?…). A switch waits only for those (final review F9; spec §8.3, §10): the rest of the ERP refetches on realtime
// pings and on timers, which would stretch a hold to the cap on a busy floor. Its one read of the ERP, the parties (/customers,
// /vendors), fills in after the swap.
export function gaOwnRequest(url) {
  return /^\/general-accounting(?:[/?#]|$)/.test(String(url ?? ''));
}

// Whether a request's start or settle (requestWatch's event: { kind, seq, url }) counts as activity for a switch whose mark is `mark`,
// restarting its quiet period: only one of General Accounting's own requests, started after the mark.
export function gaSwitchActivity(event, mark) {
  return Boolean(event) && event.seq > mark && gaOwnRequest(event.url);
}

// May the prepared screen take the stage? Its code first (always), then the figures settling, or the cap.
export function gaSwitchReady({ codeReady, codeLoading, pending, startedAt, lastActivityAt, now,
  quietMs = GA_SWITCH_QUIET_MS, capMs = GA_SWITCH_CAP_MS }) {
  if (!(codeReady && codeLoading === 0)) return false;
  if (now - startedAt >= capMs) return true;
  return pending === 0 && now - lastActivityAt >= quietMs;
}

export function gaScreenKeysLive(role) {
  return role !== GA_SCREEN_INCOMING && role !== GA_SCREEN_UNDER;
}

// Whether a screen's keys fire (final review F3). While a switch waits, no screen's do: the page on show keeps its dialogs and what its
// key bar and the shortcut sheet draw (gaScreenKeysLive still says so), but a key of its own would open something of that page that
// the swap then takes away, with whatever was typed in it. Only what is registered outside every screen fires then: the shell's keys
// (so F8 is voucher entry over the page on show), the bar's More menu, the shell's dialogs, and the switch's own Esc.
export function gaScreenKeysFire(role, waiting) {
  return !waiting && gaScreenKeysLive(role);
}

// How Esc cancels a switch a push made, for the page on show (final review F4). `steps` are this visit's history entries in order, as
// the shell keeps them for its drill path ([{ key }], the last the current one); `shown` is the page on show's location. Its own entry,
// when the steps still hold it before the current one, is gone back to: one step after a click (the click pushed the screen being
// prepared), more after clicks made while the switch waited, each of which pushed one. Otherwise (the click came while a move back
// waited, which had already left the page's entry) its address takes the place of the clicked screen, which was never shown.
// { back: -n } or { to, replace: true }.
export function gaSwitchCancel(steps, shown) {
  const list = steps || [];
  const last = list.length - 1;
  const at = shown ? list.findIndex(s => s && s.key === shown.key) : -1;
  if (at >= 0 && at < last) return { back: at - last };
  return { to: `${shown.pathname}${shown.search || ''}`, replace: true };
}

// What Esc does while a switch waits with a page on show (`waiting`: { shown, push }, as GaScreens says it: gaSwitchWaits). A switch a
// push made is cancelled: back to the page on show (gaSwitchCancel). Any other (re-review N1) was made by a move back, or a replace of
// the page's own entry, which has already left that page: Esc keeps going back, as the shell's own Esc does from the screen being
// prepared ({ climb: true }: the shell's back(), one step back through the visit or, with none behind, the screen's parent in its
// place — exactly what Esc does there once the swap is done), so Esc pressed again and again climbs, as in Tally, instead of undoing
// the first press and writing the page on show over the entry it reached. Where the climb lands is the drill path's to keep right
// (nav.js gaStepsAfter: after a reload, N2).
export function gaSwitchEsc(waiting, steps) {
  if (!waiting || !waiting.shown || waiting.push !== true) return { climb: true };
  return gaSwitchCancel(steps, waiting.shown);
}

// Whether voucher entry, opened at `target` while a switch waits (`waiting`: { shown, push }, or null), takes the place of the screen
// being prepared in the history. It is drawn over the page on show (rule 5), and that screen was never shown, so when a click on the page
// on show pushed it (gaSwitchCancel: one step back), the form replaces it, and Esc from the form, one step back, returns to the page
// underneath (spec §8.3) instead of to the page that was clicked. Only a push's switch (re-review N3): after a move back the steps may
// point the wrong way, or count a Forward as one step, and the form would overwrite an entry the person had seen.
export function gaEntryReplacesSwitch(waiting, steps, target) {
  if (!waiting || !waiting.shown || waiting.push !== true || !gaIsOverScreen(target)) return false;
  return gaSwitchCancel(steps, waiting.shown).back === -1;
}

export function gaScreenShowsDialogs(role) {
  return role !== GA_SCREEN_INCOMING;
}
