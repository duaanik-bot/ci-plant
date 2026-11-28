// Integrations: the ERP's own documents reaching the books (design 2026-11-20 §8.4; master §1 "one source of truth", §4 rows A, B42, B54,
// §8). Route: /general-accounting/integrations/:tab — Sources · Rules · Preview & run · Exceptions · History (the shell routes
// integrations/*; ?tab= works too). Props: { me, book, can, setBook, reloadMe }, as every page of the shell is given.
//
// One job per tab. Sources says what each ERP module posts and how it stands; Rules maps a source to this book's ledgers (nothing is on
// until someone switches it on); Preview & run shows what a run would post and runs it; Exceptions holds what needs a person — documents
// changed or deleted since posting, failures, picks waiting in review mode — and every document's register; History keeps every run. A
// document's number opens it in its ERP module, an entry's number opens the voucher drawer, and the voucher drawer names its ERP document.
// Keys: Alt+1…Alt+5 the tabs, Ctrl+O related screens; each tab shows its own verbs in its key bar (Ctrl+A saves a rule or runs, Alt+V
// previews). The source picked is kept in the address (?source=), so a tab change keeps it and a link is exact.
import { lazy, Suspense, useCallback, useMemo, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { KpiCard, KpiRow, PageHeader, Tabs } from '../../components/ui.jsx';
import Letterhead from '../../components/general-accounting/reports/Letterhead.jsx';
import ActionRail from '../../components/general-accounting/shell/ActionRail.jsx';
import RelatedDrawer, { useGaRelated } from '../../components/general-accounting/shell/RelatedDrawer.jsx';
import { useGaCrumb } from '../../components/general-accounting/shell/ModuleHeader.jsx';
import { IntContext, useIntData } from '../../components/general-accounting/integrations/parts.jsx';
import SourcesTab from '../../components/general-accounting/integrations/SourcesTab.jsx';
import RulesTab from '../../components/general-accounting/integrations/RulesTab.jsx';
import PreviewTab from '../../components/general-accounting/integrations/PreviewTab.jsx';
import ExceptionsTab from '../../components/general-accounting/integrations/ExceptionsTab.jsx';
import HistoryTab from '../../components/general-accounting/integrations/HistoryTab.jsx';
import { useGaHotkeys } from '../../lib/general-accounting/hotkeys.js';
import { GA_INT_TABS, gaIntTabOf } from '../../lib/general-accounting/integrations.js';

const VoucherDetail = lazy(() => import('../../components/general-accounting/VoucherDetail.jsx'));
const when = at => (at ? new Date(at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');

export default function Integrations({ me, book, can, setBook }) {
  const params = useParams();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [query, setQuery] = useSearchParams();
  const pathMode = params['*'] !== undefined;
  const tab = gaIntTabOf(params['*'], query.get('tab'));
  const source = query.get('source') || null;
  const [version, setVersion] = useState(0);
  const bump = useCallback(() => setVersion(v => v + 1), []);
  const [voucherId, setVoucherId] = useState(null);
  const related = useGaRelated();

  // A tab replaces the address (it is not a drill step); the source rides along in ?source=.
  const goTab = useCallback((key, { source: nextSource } = {}) => {
    const keep = new URLSearchParams(query);
    keep.delete('tab');
    if (nextSource !== undefined) { if (nextSource) keep.set('source', nextSource); else keep.delete('source'); }
    const search = keep.toString() ? `?${keep.toString()}` : '';
    if (pathMode) navigate(`${pathname.replace(/\/integrations(\/.*)?$/, '/integrations')}/${key}${search}`, { replace: true });
    else { keep.set('tab', key); navigate(`${pathname}?${keep.toString()}`, { replace: true }); }
  }, [query, pathMode, pathname, navigate]);
  const setSource = useCallback(type => setQuery(prev => {
    const next = new URLSearchParams(prev);
    if (type) next.set('source', type); else next.delete('source');
    return next;
  }, { replace: true }), [setQuery]);

  const label = GA_INT_TABS.find(t => t.key === tab)?.label ?? 'Integrations';
  useGaCrumb(`Integrations · ${label}`);
  const { data: summary } = useIntData(`/general-accounting/integrations/summary?book=${book.id}`, version);
  const ctx = useMemo(() => ({ me, book, can, version, bump, goTab, source, setSource, openVoucher: setVoucherId }),
    [me, book, can, version, bump, goTab, source, setSource]);

  const keys = [
    ...GA_INT_TABS.map((t, i) => ({ key: `Alt+${i + 1}`, label: t.label, run: () => goTab(t.key), rail: true, group: 'Go to' })),
    { ...related.binding, group: 'Books' },
  ];
  useGaHotkeys(keys, { scope: 'Integrations' });

  const ex = summary?.exceptions?.total ?? 0;
  return (
    <IntContext.Provider value={ctx}>
      <div>
        <div className="no-print">
          <PageHeader title="Integrations" subtitle={`${book.name} · the ERP's sales, purchases, stock and payroll, posted once and only once`} />
        </div>
        <Letterhead book={book} title={`Integrations · ${label}`} subtitle="ERP documents and their entries" />
        <div className="no-print">
          <KpiRow cols={5} className="mb-4">
            <KpiCard compact label="Rules on" value={summary ? summary.rules_on : '…'} sub="of 11 ERP sources" tone="info" onClick={() => goTab('sources')} />
            <KpiCard compact label="In the books" value={summary ? summary.posted.toLocaleString('en-IN') : '…'} sub="ERP documents posted" tone="good" />
            <KpiCard compact label="Waiting" value={summary ? (summary.waiting + summary.pending).toLocaleString('en-IN') : '…'}
              sub={summary ? `${summary.waiting} drafted · ${summary.pending} to pick` : ''} tone="warn" onClick={() => goTab('exceptions')} />
            <KpiCard compact label="Exceptions" value={summary ? ex : '…'} tone={ex ? 'bad' : 'neutral'} onClick={() => goTab('exceptions')}
              sub={summary ? `${summary.exceptions.changed} changed · ${summary.exceptions.deleted} deleted · ${summary.exceptions.failed} failed` : ''} />
            <KpiCard compact label="Last run" value={summary?.last_run ? when(summary.last_run.started_at) : 'Never'}
              sub={summary?.last_run ? summary.last_run.started_by : ''} tone="neutral" onClick={() => goTab('history')} />
          </KpiRow>
        </div>
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_13rem]">
          <div className="min-w-0">
            <div className="no-print">
              <Tabs tabs={GA_INT_TABS.map(t => (t.key === 'exceptions' && ex ? { ...t, count: ex, tone: 'danger' } : t))} active={tab} onChange={key => goTab(key)} />
            </div>
            {tab === 'sources' && <SourcesTab />}
            {tab === 'rules' && <RulesTab />}
            {tab === 'preview' && <PreviewTab />}
            {tab === 'exceptions' && <ExceptionsTab />}
            {tab === 'history' && <HistoryTab />}
          </div>
          <ActionRail bindings={keys} title="Integrations" />
        </div>
        <RelatedDrawer open={related.open} onClose={related.hide} title="Related to Integrations" groups={[
          { label: 'In the books', items: [
            { label: 'Day Book: drafts', to: 'vouchers?tab=drafts', hint: 'Drafts a run made, to submit' },
            { label: 'Day Book: waiting for approval', to: 'vouchers?tab=approvals', hint: 'Entries a run submitted' },
            { label: 'Receivables', to: 'receivables', hint: 'Bills raised by posted sales invoices' },
            { label: 'Payables', to: 'payables', hint: 'Bills raised by posted purchase bills' },
          ] },
          { label: 'ERP modules', items: [
            { label: 'Sales invoices', to: '/dispatch-invoice?tab=invoices' },
            { label: 'Procurement (GRNs, POs)', to: '/procurement' },
            { label: 'Inventory (stock movements)', to: '/inventory' },
            { label: 'HR & Payroll', to: '/hr?tab=payroll' },
          ] },
        ]} />
        {voucherId != null && (
          <Suspense fallback={null}>
            <VoucherDetail id={voucherId} me={me} book={book} setBook={setBook} onClose={() => setVoucherId(null)} onChanged={bump} onOpen={setVoucherId} />
          </Suspense>
        )}
      </div>
    </IntContext.Provider>
  );
}
