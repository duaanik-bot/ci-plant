// Setup: the chart of accounts, the months and years, the numbering series, the year-end close, the book's feature switches, the
// opening balances, the approval rules, who has access, and the activity log (spec §10; the Core slice's three, master design rows B4,
// B23, C1). Props: { me, book, can, setBook, reloadMe }.
//
//   /general-accounting/setup                        the first tab this login may see (Chart of Accounts)
//   /general-accounting/setup/:tab                   chart-of-accounts · months-years · numbering · year-end · features ·
//                                                    opening-balances · approval-rules · access · activity-log
//   /general-accounting/setup/activity-log?from&to&user&entity     the log's period and its two filters
//
// The shell routes everything under /general-accounting/setup to this page (setup/*), and the tab is the part after it (gaSetupTab). A tab whose
// capability the login lacks is not shown, and a link to one lands on the first tab it may see:
//
//   Chart of Accounts, Months & Years, Numbering, Year-end, Features, Activity Log   view
//   Opening Balances                                                                import
//   Approval Rules, Access                                                          admin
//
// Numbering, Year-end and Features are the Core slice's screens (components/general-accounting/core/), each given { book, can }: what a
// login may change there is the screen's own business (the admin sets a series, closes a year, switches a feature).
//
// What each tab may DO is that tab's own business and goes by the same capabilities (the screens hide what a login cannot do; the server
// refuses it regardless). The period of the Activity Log is the Reports page's (gaReportRange: the financial year to date, from the day
// the books begin in their first year) and lives in the URL, with the person and the kind of change, so a link is exact and Back returns
// to it. A change to it replaces the history entry, and moving to another tab adds one.
//
// The page is drawn afresh when the book changes (the key on Routes in the shell), so nothing one book showed sits under another's name.
// Opening Balances is the wizard that turns Tally's balances into the Opening voucher (OpeningBalances: upload, match, check, build); it
// keeps its place on the server between visits, so it is drawn whole whenever the tab is opened.
// Data export (design 2026-11-20 §8.0 item 9, §8.6) is a page of its own under Setup, /general-accounting/setup/data-export, which the
// shell routes ahead of this one; the header's button opens it.
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Button, PageHeader, Tabs } from '../../components/ui.jsx';
import ActivityLog from '../../components/general-accounting/ActivityLog.jsx';
import ApprovalRules from '../../components/general-accounting/ApprovalRules.jsx';
import ChartOfAccounts from '../../components/general-accounting/ChartOfAccounts.jsx';
import GeneralAccountingAccess from '../../components/general-accounting/GeneralAccountingAccess.jsx';
import MonthsYears from '../../components/general-accounting/MonthsYears.jsx';
import FeatureSwitches from '../../components/general-accounting/core/FeatureSwitches.jsx';
import NumberingSeries from '../../components/general-accounting/core/NumberingSeries.jsx';
import YearEnd from '../../components/general-accounting/core/YearEnd.jsx';
import OpeningBalances from './OpeningBalances.jsx';
import { dayOf } from '../../lib/dayOf.js';
import { gaQueryWith } from '../../lib/general-accounting/page.js';
import { gaReportRange } from '../../lib/general-accounting/reports.js';
import { GA_ENTITY_CHOICES, gaSetupTab, gaSetupTabMove, gaSetupTabs } from '../../lib/general-accounting/setup.js';

export default function Setup({ me, book, can, reloadMe }) {
  const navigate = useNavigate();
  const tabs = gaSetupTabs(can);
  const tab = gaSetupTab(useParams()['*'], can);
  const [query, setQuery] = useSearchParams();
  const { from, to } = gaReportRange(query, dayOf(new Date()), book.books_begin);
  const user = query.get('user') ?? '';
  const entity = GA_ENTITY_CHOICES.some(c => c.key === query.get('entity')) ? query.get('entity') : '';

  const change = updates => setQuery(previous => gaQueryWith(previous, updates), { replace: true });
  // A click on the tab you are on goes nowhere (gaSetupTabMove): it would only add a history entry for a page that did not change.
  const goTab = key => {
    const path = gaSetupTabMove(tab, key);
    if (path) navigate(path);
  };

  return (
    <div>
      <PageHeader title="Setup" subtitle={`${book.name} · the chart of accounts, months, numbering, year-end, features, approval rules, access and the activity log`}
        actions={<Link to="/general-accounting/setup/data-export"><Button variant="secondary">Data export</Button></Link>} />
      {tab === null ? (
        <p className="py-12 text-center text-sm text-slate-500">Nothing in Setup is open to this login.</p>
      ) : (
        <>
          <Tabs tabs={tabs} active={tab} onChange={goTab} />
          {tab === 'chart-of-accounts' && <ChartOfAccounts book={book} can={can} />}
          {tab === 'months-years' && <MonthsYears book={book} can={can} />}
          {tab === 'numbering' && <NumberingSeries book={book} can={can} />}
          {tab === 'year-end' && <YearEnd book={book} can={can} />}
          {tab === 'features' && <FeatureSwitches book={book} can={can} />}
          {tab === 'opening-balances' && <OpeningBalances me={me} book={book} can={can} />}
          {tab === 'approval-rules' && <ApprovalRules book={book} can={can} />}
          {tab === 'access' && <GeneralAccountingAccess me={me} book={book} reloadMe={reloadMe} />}
          {tab === 'activity-log' && <ActivityLog book={book} from={from} to={to} user={user} entity={entity} onPeriod={change} onFilters={change} />}
        </>
      )}
    </div>
  );
}
