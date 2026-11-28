// Reports: every report of General Accounting (spec §9.2, §10; design 2026-11-20 §8.6; MASTER §3, §6, §8). Props: { me, book, setBook } (what the
// login may do is the book's own roles, gaCan, as the shell's `can` is).
//
//   /general-accounting/reports/<tab>?from&to…   the tab is the part after /reports/ (gaReportTab), in four groups:
//     Statements  Trial Balance · Profit & Loss · Balance Sheet · Cash Flow · Ratios
//     Books       Ledger · General Ledger · Day Book · Journal · Sales · Purchase · Item-wise Sales · Item-wise Purchases
//     Analysis    Columnar · Projection · Exceptions · Pending Orders · Consolidated (when the Core slice's screen is there)
//     Checks      Closing Stock · Mapping · Parallel Run · Self-approved · Waiting for ERP
//   ...?voucher=<id>                                that voucher, open over the report
//
// The Foundation's five (Trial Balance, Ledger, Journal Register, Parallel Run, Self-approved) are as they were, each now inside the frame
// of the slice's reports, which records every export. The period is in the URL (?from and ?to); a report opened with none takes the
// session's period (Alt+F2, useGaPeriod), from the day the books begin in their first year (ruling R58). Changing the period or an
// option replaces the history entry; moving to another report or drilling down adds one, and the drill path rides in the history entry,
// so the breadcrumb names it and Esc walks back up it (MASTER §8.8).
//
// What is open in the trial balance is held here and not in the tab, so it is still open when Back returns from a ledger. A voucher
// changed from its detail (a reversal) moves `version`, which every report reads as "ask again".
//
// Ledger with no ledger chosen is the list of ledgers (LedgerStatement, design 2026-11-21 §C): a ledger opened from it is a new step
// of the history (openLedger), so Esc and Back come back to the list; "Change ledger" on a statement swaps the ledger in place.
import { Suspense, useMemo, useState } from 'react';
import { gaLazy } from '../../lib/general-accounting/gaLazy.js';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { GroupedTabs, PageHeader } from '../../components/ui.jsx';
import JournalRegister, { SelfApproved } from '../../components/general-accounting/JournalRegister.jsx';
import LedgerStatement from '../../components/general-accounting/LedgerStatement.jsx';
import ParallelRun from '../../components/general-accounting/ParallelRun.jsx';
import TrialBalance from '../../components/general-accounting/TrialBalance.jsx';
import VoucherDetail from '../../components/general-accounting/VoucherDetail.jsx';
import ReportFrame from '../../components/general-accounting/reports/ReportFrame.jsx';
import { Breadcrumb, Skeleton, gaScreenFree, useDrillTrail } from '../../components/general-accounting/reports/reportKit.jsx';
import { dayOf } from '../../lib/dayOf.js';
import { gaCan } from '../../lib/general-accounting/caps.js';
import { useGaHotkeys } from '../../lib/general-accounting/hotkeys.js';
import { gaQueryWith } from '../../lib/general-accounting/page.js';
import { useGaPeriod } from '../../lib/general-accounting/period.js';
import { gaLedgerPath, gaPeriodText, gaReportRange, gaTabMove } from '../../lib/general-accounting/reports.js';
import { gaReportGroups, gaReportTab, gaTabLabel, gaTabOf, gaWithPeriod } from '../../lib/general-accounting/reports-ext.js';

const ProfitLoss = gaLazy(() => import('../../components/general-accounting/reports/ProfitLoss.jsx'));
const BalanceSheet = gaLazy(() => import('../../components/general-accounting/reports/BalanceSheet.jsx'));
const CashFlow = gaLazy(() => import('../../components/general-accounting/reports/CashFlow.jsx'));
const Ratios = gaLazy(() => import('../../components/general-accounting/reports/Ratios.jsx'));
const GeneralLedger = gaLazy(() => import('../../components/general-accounting/reports/GeneralLedger.jsx'));
const Register = gaLazy(() => import('../../components/general-accounting/reports/Register.jsx'));
const Columnar = gaLazy(() => import('../../components/general-accounting/reports/Columnar.jsx'));
const CashProjection = gaLazy(() => import('../../components/general-accounting/reports/CashProjection.jsx'));
const Exceptions = gaLazy(() => import('../../components/general-accounting/reports/Exceptions.jsx'));
const ClosingStock = gaLazy(() => import('../../components/general-accounting/reports/ClosingStock.jsx'));
const Mapping = gaLazy(() => import('../../components/general-accounting/reports/Mapping.jsx'));
// Own invoicing's (plan 2026-11-23 Task 18): read from the bill forms' rows and the sales orders.
const PendingOrders = gaLazy(() => import('../../components/general-accounting/reports/PendingOrders.jsx'));
const ItemRegister = gaLazy(() => import('../../components/general-accounting/reports/ItemRegister.jsx'));
const WaitingItems = gaLazy(() => import('../../components/general-accounting/reports/WaitingItems.jsx'));

// The consolidated statements are the Core slice's (S8): the tab is drawn once its screen is in the build.
const CONSOLIDATED = Object.values(import.meta.glob('../../components/general-accounting/*/Consolidated.jsx'))[0] ?? null;
const Consolidated = CONSOLIDATED ? gaLazy(CONSOLIDATED) : null;

export default function Reports({ me, book, setBook }) {
  const navigate = useNavigate();
  const tab = gaReportTab(useParams()['*']);
  const period = useGaPeriod();
  const [params, setQuery] = useSearchParams();
  // The URL's own period, or the session's (useGaPeriod) where the URL names none.
  const query = useMemo(() => gaWithPeriod(params, period, book.books_begin), [params, period, book.books_begin]);
  const { from, to } = gaReportRange(query, dayOf(new Date()), book.books_begin);
  const can = cap => gaCan(book.roles, cap);
  const { trail, drillTo, back } = useDrillTrail(gaTabLabel(tab));

  const idOf = name => (/^\d+$/.test(query.get(name) ?? '') ? Number(query.get(name)) : null);
  const ledgerId = idOf('ledger');
  const voucherId = idOf('voucher');

  const change = updates => setQuery(previous => gaQueryWith(previous, updates), { replace: true });

  const [expanded, setExpanded] = useState(() => new Set());
  const [showEmpty, setShowEmpty] = useState(false);
  const [version, setVersion] = useState(0);

  // A click on the tab you are on goes nowhere (gaTabMove): it would drop the chosen ledger and add a history entry for nothing.
  const goTab = key => {
    const path = gaTabMove(tab, key, query);
    if (path) navigate(path);
  };
  // A ledger row opens the Ledger tab for the same period, unless the report names its own.
  const openLedger = (id, period = { from, to }) => navigate(gaLedgerPath(id, period.from, period.to));
  const shared = { book, from, to, onPeriod: change, onVoucher: id => change({ voucher: id }), version };
  // setBook rides along so a report that spans the books (S8's Consolidated) can open a line in its own book.
  const mine = { ...shared, query, change, drillTo, can, setBook, today: dayOf(new Date()), onChanged: () => setVersion(n => n + 1) };

  // Esc walks back up the drill path, when there is one and nothing is open over the report.
  useGaHotkeys([{ key: 'Esc', label: 'Back up the drill path', run: back, when: () => trail.length > 0 && voucherId == null && gaScreenFree() }], { scope: 'Reports' });

  // The Foundation's reports in the slice's frame: their export recorded, their keys shown. The parallel run picks its upload itself,
  // so its export is the table's own.
  const framed = (key, node, exportParams, noExport = false) => (
    <ReportFrame book={book} tab={key} title={gaTabLabel(key)} periodText={key === 'parallel-run' ? '' : gaPeriodText(from, to)} from={from} to={to}
      onPeriod={key === 'parallel-run' ? undefined : p => change(p)} exportParams={noExport ? undefined : exportParams} exportReport={noExport ? null : key} drillTo={drillTo}>
      {node}
    </ReportFrame>
  );

  return (
    <div>
      <PageHeader title="Reports" subtitle={`${book.name} · statements, books, analysis and checks`} />
      <div className="no-print">
        <GroupedTabs groups={gaReportGroups(key => key === 'consolidated' && Boolean(Consolidated))} active={tab} onChange={goTab} />
      </div>
      <Breadcrumb trail={trail} current={gaTabOf(tab)?.label ?? 'Report'} onBack={back} />

      {tab === 'trial-balance' && framed('trial-balance',
        <TrialBalance {...shared} expanded={expanded} onExpanded={setExpanded} showEmpty={showEmpty} onShowEmpty={setShowEmpty} onLedger={openLedger} />,
        { from, to })}
      {tab === 'ledger' && framed('ledger', <LedgerStatement {...shared} can={can} ledgerId={ledgerId} onPickLedger={id => change({ ledger: id })}
        onOpenLedger={id => openLedger(id)} />, { ledger: ledgerId, from, to }, ledgerId == null || Boolean(book.scoped))}
      {tab === 'journal-register' && framed('journal-register', <JournalRegister {...shared} />, { from, to })}
      {tab === 'parallel-run' && framed('parallel-run', <ParallelRun book={book} onLedger={openLedger} version={version} />, null, true)}
      {tab === 'self-approved' && framed('self-approved', <SelfApproved {...shared} />, { from, to })}

      <Suspense fallback={<Skeleton />}>
        {tab === 'profit-loss' && <ProfitLoss {...mine} />}
        {tab === 'balance-sheet' && <BalanceSheet {...mine} />}
        {tab === 'cash-flow' && <CashFlow {...mine} />}
        {tab === 'ratios' && <Ratios {...mine} />}
        {tab === 'general-ledger' && <GeneralLedger {...mine} />}
        {(tab === 'day-book' || tab === 'sales-register' || tab === 'purchase-register') && <Register {...mine} tab={tab} kind={gaTabOf(tab).register} />}
        {tab === 'columnar' && <Columnar {...mine} />}
        {tab === 'cash-projection' && <CashProjection {...mine} />}
        {tab === 'exceptions' && <Exceptions {...mine} />}
        {tab === 'closing-stock' && <ClosingStock {...mine} />}
        {tab === 'mapping' && <Mapping {...mine} />}
        {tab === 'pending-orders' && <PendingOrders {...mine} tab={tab} />}
        {(tab === 'sales-items' || tab === 'purchase-items') && <ItemRegister {...mine} tab={tab} side={gaTabOf(tab).side} />}
        {tab === 'waiting-items' && <WaitingItems {...mine} tab={tab} />}
        {tab === 'consolidated' && Consolidated && <Consolidated {...mine} />}
      </Suspense>

      {voucherId != null && (
        <VoucherDetail id={voucherId} me={me} book={book} setBook={setBook} onClose={() => change({ voucher: null })}
          onChanged={() => setVersion(n => n + 1)} onOpen={id => change({ voucher: id })} />
      )}
    </div>
  );
}
