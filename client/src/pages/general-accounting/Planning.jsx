// Planning (design 2026-11-20 §8.1; master design rows A, B26–28, B31, B58, B59): the S1 slice's page. Props: { me, book, can, setBook,
// reloadMe }, as every page of the shell is given. Route: /general-accounting/planning/:tab (master design §6), the tab one of
//
//   dimensions        the book's dimensions (department, project…) and their values, a tree, each value with its owner
//   budgets           budgets by year: rows by ledger or group × dimensions × month; draft → submitted → approved → archived
//   budget-vs-actual  a budget against the posted actuals, by month, quarter, year to date or year, by dimension value, with drills
//   recurring         recurring entries (rent, EMI, salary), their schedule, "Run due now" and their run history
//   memo              memorandum and optional vouchers (Convert to regular) and auto-reversing journals
//
// A link that still says ?tab= (made while the shell routed only /planning) opens that tab too (planning.js gaPlanningTab). Each tab reads
// what it shows itself and refreshes when another login changes a General Accounting table. What a login is offered follows its
// capabilities (caps.js: ledger for dimensions, budget for budgets, approve to approve one, enter for recurring entries and the run-due
// job); the server refuses regardless. A department head's grant (limited to some departments) sees their own departments' values,
// budget rows and actuals.
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { PageHeader, Tabs } from '../../components/ui.jsx';
import BudgetsTab from '../../components/general-accounting/planning/BudgetsTab.jsx';
import BvaTab from '../../components/general-accounting/planning/BvaTab.jsx';
import DimensionsTab from '../../components/general-accounting/planning/DimensionsTab.jsx';
import MemoTab from '../../components/general-accounting/planning/MemoTab.jsx';
import RecurringTab from '../../components/general-accounting/planning/RecurringTab.jsx';
import { GA_PLANNING_TABS, gaPlanningPath, gaPlanningTab } from '../../lib/general-accounting/planning.js';

const SUBTITLE = {
  dimensions: 'the departments, projects and other dimensions every line can be tagged with',
  budgets: 'budgets by ledger or group, dimension and month, and their approval',
  'budget-vs-actual': 'each budget against what was posted, by month, quarter or year to date',
  recurring: 'entries that recur — rent, EMI, salary — and their runs',
  memo: 'memorandum and optional vouchers, and journals that reverse themselves',
};

export default function Planning({ me, book, can }) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [params] = useSearchParams();
  const tab = gaPlanningTab(pathname, params);
  const go = key => { if (key !== tab) navigate(gaPlanningPath(key)); };

  return (
    <div>
      <PageHeader title="Planning" subtitle={`${book.name} · ${SUBTITLE[tab]}`} />
      <Tabs tabs={GA_PLANNING_TABS} active={tab} onChange={go} />
      {tab === 'dimensions' && <DimensionsTab book={book} can={can} />}
      {tab === 'budgets' && <BudgetsTab me={me} book={book} can={can} />}
      {tab === 'budget-vs-actual' && <BvaTab book={book} can={can} />}
      {tab === 'recurring' && <RecurringTab me={me} book={book} can={can} />}
      {tab === 'memo' && <MemoTab me={me} book={book} can={can} />}
    </div>
  );
}
