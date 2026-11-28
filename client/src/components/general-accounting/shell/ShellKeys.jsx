// ShellKeys: General Accounting's global keyboard layer (S9, master design §5) and the dialogs it opens. The shell draws it once,
// around every page of the module (pages/general-accounting/GeneralAccounting.jsx):
//
//   <ShellKeys me={me} book={book} can={can} setBook={setBook}>{the header and the pages}</ShellKeys>
//
// The keys are keys.js' (gaShellBindings: every row of Anik's Tally list the shell binds, then General Accounting's own keys), bound
// with useGaHotkeys under the scope 'General Accounting', so any screen's own binding of the same key wins (a report's F2 changes
// its period; the shell's changes the current date). Every one of them stands back while a dialog, a drawer or a pop-up of the ERP
// is open (hotkeys.js gaOverlayOpen): the dialog's own keys and its Esc come first, as in Tally.
//
// What a key leads to is a path (`to`: under /general-accounting, or an ERP screen with a leading '/', which opens only for a login
// the ERP lets in — the ERP's module ticks, modules.js canAccess) or one of the handlers below, named in keys.js GA_SHELL_RUNS.
// `ledgerList` (the Gateway's Ledger, L) opens the list of ledgers in a dialog (LedgerList, loaded when first asked for); a ledger
// picked there opens its statement for the session's period (Alt+F2), the dialog closing first.
//
// The drill path. The shell keeps the General Accounting screens of this visit in order (nav.js gaStepsAfter: PUSH adds one, REPLACE
// swaps the last, Back and Forward find theirs; one they reach that the visit never held, after a reload or Back into the module, takes
// its place by its entry's position in the browser's history, never as a step forward): ModuleHeader draws them as the breadcrumb, and
// Esc walks back up them one step at a time. A screen
// reached directly (the sidebar, a bell, a bookmark) has no step before it, and Esc goes up a level instead (nav.js gaParentPath),
// replacing the screen rather than stacking a loop. In a text field Esc first leaves the field. On the Gateway, the root, Esc does
// nothing (the Gateway's own lists take their own Esc).
//
// The screens inside reach the same doors through GaShellContext (context.js): open a path, run a handler, go back, open a menu
// item, name their drill step, and the steps themselves.
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { auth } from '../../../api.js';
import { canAccess, moduleForPath } from '../../../modules.js';
import { useToast } from '../../ui.jsx';
import { gaFindBinding, gaInField, gaOverlayOpen, gaRunBinding, gaWaitingSwitch, useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { GA_SHELL_SCOPE, gaIsErpTarget, gaKeyTarget, gaShellBindings } from '../../../lib/general-accounting/keys.js';
import { GA_BASE, gaParentPath, gaRouteOf, gaStepsAfter } from '../../../lib/general-accounting/nav.js';
import { gaEntryReplacesSwitch, gaOpenState } from '../../../lib/general-accounting/screens.js';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaLedgerPath } from '../../../lib/general-accounting/reports.js';
import BookPicker from './BookPicker.jsx';
import CommandPalette from './CommandPalette.jsx';
import MasterList from './MasterList.jsx';
import MenuDialog from './MenuDialog.jsx';
import PeriodDialog from './PeriodDialog.jsx';
import ShortcutSheet from './ShortcutSheet.jsx';
import { GaShellContext } from './context.js';
import { gaMailtoUrl, gaWhatsAppUrl } from './model.js';

const LedgerList = lazy(() => import('../LedgerList.jsx'));

const noOverlay = () => !gaOverlayOpen();
const later = fn => setTimeout(fn, 0);   // after a dialog has closed, so the screen's own keys see no overlay
const onGateway = pathname => pathname.replace(/\/+$/, '') === GA_BASE;
// React Router's own number for the current history entry (the idx it keeps in the entry's history state; it survives a reload):
// gaStepsAfter places an entry the visit never held by it. A count that only goes up, so it stays true past the browser's cap on a
// tab's history. Not the Navigation API's index: that is a position in a list Chrome caps at 50 entries, which every entry after the
// cap shares and every older one shifts by (review R1). Every raw history write in the client keeps this record (ga-screens.test.js).
const historyIndex = () => (typeof window === 'undefined' ? undefined : window.history.state?.idx);

export default function ShellKeys({ me, book, can, setBook, children }) {
  const navigate = useNavigate();
  const location = useLocation();
  const navType = useNavigationType();
  const toast = useToast();
  const period = useGaPeriod();

  const [palette, setPalette] = useState(null);   // 'goto' | 'switch' | 'find'
  const [sheet, setSheet] = useState(null);       // 'here' | 'tally'
  const [menuId, setMenuId] = useState(null);
  const [dateDialog, setDateDialog] = useState(null); // 'date' | 'period'
  const [picking, setPicking] = useState(false);
  const [masters, setMasters] = useState(null);   // { mode: 'create' | 'alter', preset }
  const [ledgerList, setLedgerList] = useState(false);

  // ── The steps of this visit: the drill path, and what Esc walks back ───────────────────────────────────────────
  const [steps, setSteps] = useState([]);
  const stepsRef = useRef([]);
  const [names, setNames] = useState({});
  useEffect(() => {
    const entry = { key: location.key, path: `${location.pathname}${location.search}`, idx: historyIndex() };
    const s = gaStepsAfter(stepsRef.current, entry, navType);
    stepsRef.current = s;
    setSteps(s);
  }, [location, navType]);
  const nameStep = useCallback((key, label) => setNames(n => (n[key] === label ? n : { ...n, [key]: label })), []);
  const backTo = useCallback(index => {
    const delta = index - (stepsRef.current.length - 1);
    if (delta < 0) navigate(delta);
  }, [navigate]);

  const here = `${location.pathname}${location.search}`;
  const back = useCallback(() => {
    if (onGateway(location.pathname)) return;
    if (stepsRef.current.length >= 2) { navigate(-1); return; }
    const parent = gaParentPath(location.pathname);
    if (parent) navigate(parent, { replace: true });
  }, [location.pathname, navigate]);

  // ── Opening a path ────────────────────────────────────────────────────────────────────────────────────────────
  const open = useCallback((to, { replace = false, state } = {}) => {
    const target = gaKeyTarget(to);
    if (target == null) return;
    if (gaIsErpTarget(to)) {
      const mod = moduleForPath(to.split(/[?#]/)[0]);
      if (mod && !canAccess(auth.user, mod)) { toast.error("This login can't open that ERP screen. Ask the MD for the module."); return; }
      navigate(to, { replace, state });
      return;
    }
    if (/^vouchers\/new\//.test(to) && !can('enter')) { toast.error(`This login can't enter vouchers in ${book.name}.`); return; }
    if (target === here && !state) return;
    // Voucher entry opened while a click's switch waits (F4–F9 are the shell's keys, which fire during a hold) is drawn over the page on
    // show, so it takes the place of the screen that was being prepared, and never shown, in the history too: Esc from the form then
    // returns to that page (spec §8.3), not to the page that was clicked (final review F3; screens.js gaEntryReplacesSwitch). A screen
    // opened in the page's place (Switch To) says so in its state, so its switch is cancelled by Esc like a click's (review M1).
    navigate(target, { replace: replace || gaEntryReplacesSwitch(gaWaitingSwitch(), stepsRef.current, target), state: replace ? gaOpenState(state) : state });
  }, [navigate, toast, can, book.name, here]);

  // ── The handlers (keys.js GA_SHELL_RUNS) ──────────────────────────────────────────────────────────────────────
  const screenTitle = () => `${gaRouteOf(location.pathname)?.title ?? 'General Accounting'} · ${book.name} · General Accounting`;
  const screenUrl = () => (typeof window === 'undefined' ? here : `${window.location.origin}${here}`);
  const handlers = {
    goTo: () => setPalette('goto'),
    switchTo: () => setPalette('switch'),
    find: () => setPalette('find'),
    vouchersList: () => setMenuId('vouchers'),
    sheet: () => setSheet('here'),
    sheetHere: () => setSheet('here'),
    notifications: () => window.dispatchEvent(new CustomEvent('ci-notifications-open')),
    back: () => { if (gaInField()) document.activeElement.blur(); else back(); },
    date: () => setDateDialog('date'),
    period: () => setDateDialog('period'),
    switchBook: () => {
      if ((me?.books?.length ?? 0) > 1) setPicking(true);
      else toast.info(`This login holds one book: ${book.name}.`);
    },
    menuCompany: () => setMenuId('company'),
    menuData: () => setMenuId('data'),
    menuExchange: () => setMenuId('exchange'),
    menuImport: () => setMenuId('import'),
    menuExport: () => setMenuId('export'),
    menuShare: () => setMenuId('share'),
    menuPrint: () => setMenuId('print'),
    shareEmail: () => { window.location.assign(gaMailtoUrl(screenTitle(), screenUrl())); },
    shareWhatsApp: () => { window.open(gaWhatsAppUrl(screenTitle(), screenUrl()), '_blank', 'noopener,noreferrer'); },
    copyLink: () => {
      const url = screenUrl();
      if (!navigator.clipboard?.writeText) { toast.info(url); return; }
      navigator.clipboard.writeText(url).then(() => toast.success('Link copied'), () => toast.error("The link couldn't be copied."));
    },
    print: () => { if (!gaRunBinding('Ctrl+P', { exclude: [GA_SHELL_SCOPE] })) window.print(); },
    exportScreen: () => {
      if (!gaRunBinding('Ctrl+E', { exclude: [GA_SHELL_SCOPE] })) {
        toast.info('This screen has no export of its own. The whole book is under Setup › Data export.');
      }
    },
    attention: () => open('', { replace: onGateway(location.pathname), state: { gaFocus: 'attention', at: Date.now() } }),
    create: preset => setMasters({ mode: 'create', preset: preset ?? null }),
    alter: preset => setMasters({ mode: 'alter', preset: preset ?? null }),
    ledgerList: () => setLedgerList(true),
  };
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const run = useCallback((name, arg) => {
    const fn = handlersRef.current[name];
    if (typeof fn === 'function') fn(arg);
    else console.error('[ga shell] no handler', name);
  }, []);

  // A menu item or palette entry: another menu, a handler, or a path.
  const openItem = useCallback((entry, { replace = false } = {}) => {
    if (!entry) return;
    if (entry.menu) { setMenuId(entry.menu); return; }
    if (entry.run) { later(() => run(entry.run, entry.preset)); return; }
    if (entry.to != null) open(entry.to, { replace });
  }, [open, run]);

  // ── The keys ──────────────────────────────────────────────────────────────────────────────────────────────────
  const openRef = useRef(open);
  openRef.current = open;
  const bindings = useMemo(() => gaShellBindings().map(b => ({
    key: b.key,
    label: b.label,
    when: noOverlay,
    run: () => (b.run ? run(b.run) : openRef.current(b.to)),
  })), [run]);
  useGaHotkeys(bindings, { scope: GA_SHELL_SCOPE, outer: true });

  const context = useMemo(() => ({
    open, run, back, openItem, menu: id => setMenuId(id), provided: true,
    steps, names, nameStep, backTo,
    hasScreenBinding: key => Boolean(gaFindBinding(key, { exclude: [GA_SHELL_SCOPE] })),
  }), [open, run, back, openItem, steps, names, nameStep, backTo]);

  // A pick in a menu dialog: another menu opens in its place; anything else closes it first, then runs.
  const pickFromMenu = item => {
    if (item.menu) { setMenuId(item.menu); return; }
    setMenuId(null);
    later(() => openItem(item));
  };

  return (
    <GaShellContext.Provider value={context}>
      {children}
      {palette && <CommandPalette mode={palette} book={book} can={can} onClose={() => setPalette(null)} />}
      {sheet && <ShortcutSheet openAt={sheet} onClose={() => setSheet(null)} />}
      {menuId && <MenuDialog menuId={menuId} can={can} canExport={book.can_export} onPick={pickFromMenu} onClose={() => setMenuId(null)} />}
      {dateDialog && <PeriodDialog kind={dateDialog} onClose={() => setDateDialog(null)} />}
      {picking && <BookPicker books={me.books} current={book.id} onPick={setBook} onClose={() => setPicking(false)} />}
      {masters && <MasterList mode={masters.mode} preset={masters.preset} book={book} can={can} onClose={() => setMasters(null)} />}
      {ledgerList && (
        <Suspense fallback={null}>
          <LedgerList mode="dialog" book={book} can={can} on={period.date} from={period.from} to={period.to} onClose={() => setLedgerList(false)}
            onOpen={ledger => { setLedgerList(false); later(() => open(gaLedgerPath(ledger.id, period.from, period.to))); }} />
        </Suspense>
      )}
    </GaShellContext.Provider>
  );
}
