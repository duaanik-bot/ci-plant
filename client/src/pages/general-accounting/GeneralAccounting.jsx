// General Accounting — the books of account (ga_*): the shell every page of the module sits in (master design 2026-11-20 §6; S9 owns
// it). Its routes are the route contract, lib/general-accounting/nav.js GA_ROUTES, one each:
//
//   /general-accounting                        Gateway        the module's home (Tally's Gateway)
//   /general-accounting/overview               Overview       the dashboard
//   /general-accounting/vouchers               Vouchers       the Day Book, Approvals, Drafts
//   /general-accounting/vouchers/new/:type     VoucherEntry   a new voucher (the shell's own: journal and contra in S1's VoucherForm, the
//                                                             rest in S2's forms as they land)
//   /general-accounting/vouchers/:id/print     VoucherPrint
//   /general-accounting/vouchers/:id           VoucherOpen    a voucher by its address: it opens in the Day Book
//   /general-accounting/receivables/*  payables/*  banking/*  reports/*  compliance/*  planning/*  assets/*  integrations/*
//   /general-accounting/inbox  migration  my-work  consolidation (every book this login reads, side by side)
//   /general-accounting/setup/data-export, setup/export   DataExport   (ahead of setup/*)
//   /general-accounting/setup/*                Setup
//   anything else under /general-accounting    "No such screen"
//
// A page is found at build time (import.meta.glob over the contract's page names), and each is a chunk of its own, fetched the first
// time it is opened, so the shell stays small however large they grow. A page another part of the build has not landed yet in this
// copy is "Coming in this build" (ShellNotice) instead of breaking the build. A link made before the Vouchers page moved off the
// module's own page (…/general-accounting?voucher=12, ?tab=approvals: a bell rung earlier) lands on the Vouchers page with the same
// query, not on the Gateway.
//
// Around every page: the period and current date every screen shares (GaPeriodProvider, lib/general-accounting/period.js: F2 and
// Alt+F2), the keyboard layer with its dialogs and the drill path (shell/ShellKeys.jsx: Tally's keys, Go To, Find, the shortcut sheet,
// the top menus), the slim module header (shell/ModuleHeader.jsx: the drill path, the find bar, the top menu with its keys) and the
// screens (shell/GaScreens.jsx): on every screen, the Gateway included, the in-module bar (GaNav), then the page. A move to another
// screen holds the page on show until the next one is ready (its code in, its first figures arrived, or 0.7 s for the figures), and
// voucher entry opens over the page it was opened from (design 2026-11-24 §8.3). Header and bar are hidden on paper.
//
// The shell asks GET /general-accounting/me: who this login is, and the books it holds a General Accounting grant on, with its roles in each.
// A login with no grant at all gets one sentence and nothing else; a request that failed gets one short line and a Retry
// (never the "not switched on" sentence, which is for an answer with no books). Otherwise the pages work in ONE book at a
// time: the book switch (drawn for a login that holds more than one; F3 too) picks it, and the pick is remembered in storage under
// ga_book. Every page is given the same five things:
//
//   me       the /general-accounting/me answer
//   book     the current book: { id, code, name, billing_entity_id, books_begin, roles, can_export }
//   can      can(cap) is gaCan on this book's roles (caps.js: view, enter, ledger, import, approve, admin and the rest of design §7).
//            Export is no capability: it is the book's own can_export flag. The screens hide what a login cannot do; the server
//            refuses it regardless.
//   setBook  setBook(id) switches the shell to another of this login's books and answers true; a book the login does not
//            hold changes nothing and answers false. A bell link names a voucher and no book, so the Vouchers page uses
//            it to open a voucher in the voucher's own book.
//   reloadMe reloadMe() asks /general-accounting/me again and answers a promise of the new answer (it rejects if the request fails). Setup →
//            Access calls it after a grant or a revoke for the login's OWN id, so the books and roles every page is given follow at
//            once, with no reload (ruling R60). The shell stays on the book it is on while the new answer still lists it, falls
//            back to the first book when it does not, and with no book left says the no-grant sentence (gaBookAfterReload).
//
// The pages are drawn afresh when the book changes (the key on GaScreens), so nothing one book showed can sit on screen
// under the other's name.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { api } from '../../api.js';
import BookSwitch from '../../components/general-accounting/BookSwitch.jsx';
import GaScreens from '../../components/general-accounting/shell/GaScreens.jsx';
import Loading from '../../components/general-accounting/shell/Loading.jsx';
import ModuleHeader from '../../components/general-accounting/shell/ModuleHeader.jsx';
import ShellKeys from '../../components/general-accounting/shell/ShellKeys.jsx';
import ShellNotice from '../../components/general-accounting/shell/ShellNotice.jsx';
import VoucherOpen from '../../components/general-accounting/shell/VoucherOpen.jsx';
import { Button } from '../../components/ui.jsx';
import { gaBookAfterReload, gaBookOf, gaPickBook } from '../../lib/general-accounting/book.js';
import { gaCan } from '../../lib/general-accounting/caps.js';
import { GA_PAGES, GA_ROUTES } from '../../lib/general-accounting/nav.js';
import { GaPeriodProvider } from '../../lib/general-accounting/period.js';
import { storage } from '../../lib/safeStorage.js';
import { gaLazy } from '../../lib/general-accounting/gaLazy.js';
import { gaLoadAhead } from '../../lib/general-accounting/loadAhead.js';
import { GA_VOUCHER_FORM_LOADERS } from '../../lib/general-accounting/voucherForms.js';

// The contract's pages, found at build time: one that is not in this copy yet is simply not in the map.
const PAGE_FILES = import.meta.glob('./{Gateway,Overview,Vouchers,VoucherPrint,Receivables,Payables,SalesOrders,TradeSetup,Banking,Reports,Compliance,Planning,Assets,Inbox,Integrations,Migration,MyWork,Consolidation,DataExport,Setup}.jsx');
const PAGES = Object.fromEntries(GA_PAGES.map(name => [name, PAGE_FILES[`./${name}.jsx`] ? gaLazy(PAGE_FILES[`./${name}.jsx`]) : null]));
// The shell's own screens. Voucher entry carries the voucher forms, so it is a chunk of its own too; its loader is named once, for the
// route (through gaLazy) and for the load ahead (raw: ruling R8).
const loadVoucherEntry = () => import('../../components/general-accounting/shell/VoucherEntry.jsx');
const VoucherEntry = gaLazy(loadVoucherEntry);
const SHELL = { VoucherEntry, VoucherOpen };

// The one request for who this login is: the first load asks it, and so does reloadMe.
const loadMe = () => api.get('/general-accounting/me');

// The module's own page: the Gateway, or, for a link that still opens a voucher or a tab of the Vouchers page there (made before that page
// moved to /general-accounting/vouchers), the Vouchers page with the same query.
function Home({ Page, ...props }) {
  const { search } = useLocation();
  if (/[?&](voucher|tab)=/.test(search)) return <Navigate to={`/general-accounting/vouchers${search}`} replace />;
  return <Page {...props} />;
}

// What one route of the contract draws, given the five things every page is given.
function screenOf(route, props) {
  if (route.shell) {
    const Own = SHELL[route.shell];
    return <Own {...props} />;
  }
  const Page = PAGES[route.page];
  if (!Page) return <ShellNotice kind="coming" title={route.title} book={props.book} />;
  if (route.path === '') return <Home Page={Page} {...props} />;
  return <Page {...props} />;
}

export default function GeneralAccounting() {
  const [me, setMe] = useState(null);
  const [failed, setFailed] = useState(false);
  // How many times /general-accounting/me has been asked for: Retry asks again by moving it on.
  const [attempt, setAttempt] = useState(0);
  // What the browser kept from the last visit. gaPickBook uses it only while it still names one of this login's books.
  const [remembered, setRemembered] = useState(() => storage.getItem('ga_book'));

  useEffect(() => {
    let live = true;
    // The server's own sentence, when there is one, has already reached the toast (api.js), so it is not said again here;
    // a dropped connection has no sentence at all, which is why the failure is shown on the page.
    loadMe()
      .then(answer => { if (live) setMe(answer); })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [attempt]);

  // Every page's code, voucher entry's and the voucher forms', loaded once, the first time /me answers and never again (not on a book
  // change), so the first voucher key of a session waits for nothing (final review F7). Only here, at module open: index.html reloads
  // the page when code fails to load, and that must not happen under a half-typed voucher.
  const loadedAhead = useRef(false);
  useEffect(() => {
    if (!me || loadedAhead.current) return;
    loadedAhead.current = true;
    gaLoadAhead([...Object.values(PAGE_FILES), loadVoucherEntry, ...Object.values(GA_VOUCHER_FORM_LOADERS)]);
  }, [me]);

  const book = me ? gaPickBook(me.books, remembered) : null;
  // The book on screen, kept for reloadMe, which may be called long after the render that made it. Written by an effect and not
  // during a render, which React may throw away.
  const bookRef = useRef(null);
  useEffect(() => { bookRef.current = book; }, [book]);
  // The same function for as long as the book is the same, so a page may list it among an effect's dependencies.
  const can = useMemo(() => cap => gaCan(book?.roles, cap), [book]);
  // The one door by which the book changes, for the book switch and for the pages alike: only a book this login holds.
  const setBook = useCallback(id => {
    const next = gaBookOf(me?.books, id);
    if (!next) return false;
    setRemembered(String(next.id));
    storage.setItem('ga_book', String(next.id));
    return true;
  }, [me]);
  // Ruling R60: ask who this login is again, for a grant or a revoke that changed what it may do. The book to be on is decided with the
  // new answer in hand (gaBookAfterReload) and set together with it, so the page never draws the new roles under another book. A
  // failed request rejects for the caller, who can say so; the shell keeps what it had.
  const reloadMe = useCallback(() => loadMe().then(answer => {
    const next = gaBookAfterReload(answer.books, bookRef.current);
    setRemembered(next ? String(next.id) : null);
    setMe(answer);
    return answer;
  }), []);
  const retry = () => { setFailed(false); setAttempt(n => n + 1); };

  // The route list, one route per entry of the contract, drawn at a given location: GaScreens draws each screen it keeps alive (the
  // one on show, the one being prepared, the page under voucher entry) at that screen's own location. The same function for as long
  // as the five things every page is given are the same, so a screen a move does not touch is not drawn again (GaScreens'
  // memo(Screen); final review F10). A hook, so it comes before the shell returns early; it is drawn only once there is a book.
  const routesFor = useCallback(location => {
    const props = { me, book, can, setBook, reloadMe };
    return (
      <Routes location={location}>
        {GA_ROUTES.map(route => (route.path === ''
          ? <Route key="index" index element={screenOf(route, props)} />
          : <Route key={route.path} path={route.path} element={screenOf(route, props)} />))}
        <Route path="*" element={<ShellNotice kind="missing" book={book} />} />
      </Routes>
    );
  }, [me, book, can, setBook, reloadMe]);

  if (!me) {
    return failed ? (
      <div className="flex flex-col items-center gap-3 py-20 text-sm text-slate-500">
        <p>General Accounting didn't load.</p>
        <Button variant="secondary" onClick={retry}>Retry</Button>
      </div>
    ) : <Loading />;
  }
  if (!book) return <p className="py-20 text-center text-sm text-slate-500">General Accounting isn't switched on for this login — ask the MD.</p>;

  return (
    <GaPeriodProvider>
      <ShellKeys me={me} book={book} can={can} setBook={setBook}>
        {me.books.length > 1 && (
          <div className="no-print">
            <BookSwitch books={me.books} value={book.id} onChange={setBook} />
          </div>
        )}
        <ModuleHeader />
        <GaScreens key={book.id} routes={routesFor} />
      </ShellKeys>
    </GaPeriodProvider>
  );
}
