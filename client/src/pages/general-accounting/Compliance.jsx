// Compliance: General Accounting's compliance workspace (design 2026-11-20 §8.3; master design §3, §6, §8). Route:
// /general-accounting/compliance/:tab — Calendar · Rules · Tax codes · GST returns · ITC · TDS · Connectors · Tax profile. Props:
// { me, book, can, setBook, reloadMe }, as every page of the shell is given.
//
// One focused job per tab, in CI ERP's own look. Every count and amount on a return drills to the vouchers behind it (a drawer), and
// a voucher number opens the voucher. The statutory masters and details (GST registration, HSN/SAC and GST rates, TDS nature of
// payment, TCS nature of goods; the company's GST, TDS, TCS and PAN details) open from a type-to-filter list (Ctrl+Alt+S) as
// modals or drawers; the shell's Create/Alter list reaches the same forms with ?open=<id> (gst-registration, hsn-gst, tds-nature,
// tcs-nature, company-gst, company-tds, company-tcs, company-pan). Nothing here files anything: returns are prepared, downloaded,
// filed on the government portal and recorded as filed.
//
// The tab is the path's last part when the shell routes compliance/* (master §6), else ?tab=; either way the page moves by both.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { PageHeader, Tabs, Button } from '../../components/ui.jsx';
import VoucherDetail from '../../components/general-accounting/VoucherDetail.jsx';
import Letterhead from '../../components/general-accounting/reports/Letterhead.jsx';
import { ComplianceContext, VoucherList } from '../../components/general-accounting/compliance/parts.jsx';
import Drawer from '../../components/general-accounting/shell/Drawer.jsx';
import KeyBar from '../../components/general-accounting/shell/KeyBar.jsx';
import CalendarTab from '../../components/general-accounting/compliance/CalendarTab.jsx';
import RulesTab from '../../components/general-accounting/compliance/RulesTab.jsx';
import TaxCodesTab from '../../components/general-accounting/compliance/TaxCodesTab.jsx';
import GstTab from '../../components/general-accounting/compliance/GstTab.jsx';
import ItcTab from '../../components/general-accounting/compliance/ItcTab.jsx';
import TdsTab from '../../components/general-accounting/compliance/TdsTab.jsx';
import ConnectorsTab from '../../components/general-accounting/compliance/ConnectorsTab.jsx';
import ProfileTab from '../../components/general-accounting/compliance/ProfileTab.jsx';
import Statutory, { STATUTORY_ITEMS } from '../../components/general-accounting/compliance/Statutory.jsx';
import { useGaHotkeys } from '../../lib/general-accounting/hotkeys.js';

export const COMPLIANCE_TABS = Object.freeze([
  { key: 'calendar', label: 'Calendar' }, { key: 'rules', label: 'Rules' }, { key: 'tax-codes', label: 'Tax codes' },
  { key: 'gst', label: 'GST returns' }, { key: 'itc', label: 'ITC' }, { key: 'tds', label: 'TDS' }, { key: 'connectors', label: 'Connectors' },
  { key: 'profile', label: 'Tax profile' },
]);
const TAB_KEYS = COMPLIANCE_TABS.map(t => t.key);

export default function Compliance({ me, book, can, setBook }) {
  const params = useParams();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [query, setQuery] = useSearchParams();
  // compliance/* gives the rest of the path; an exact route gives none, and ?tab= says it.
  const pathMode = params['*'] !== undefined || params.tab !== undefined;
  const fromPath = (params.tab ?? params['*'] ?? '').split('/')[0];
  const tab = TAB_KEYS.includes(fromPath) ? fromPath : TAB_KEYS.includes(query.get('tab')) ? query.get('tab') : 'calendar';
  const go = useCallback(key => {
    if (pathMode) {
      // A tab is not a drill step: it replaces the address, so the shell's breadcrumb and Back stay one step for the page.
      const base = pathname.replace(/\/compliance(\/.*)?$/, '/compliance');
      navigate(`${base}/${key}`, { replace: true });
    } else {
      setQuery(prev => { const next = new URLSearchParams(prev); next.set('tab', key); return next; }, { replace: true });
    }
  }, [pathMode, pathname, navigate, setQuery]);

  const [palette, setPalette] = useState(false);
  const [statutory, setStatutory] = useState(null);   // the id of the statutory master or detail open
  const [drillState, setDrillState] = useState(null); // { title, ids, documents }
  const [voucherId, setVoucherId] = useState(null);
  const [version, setVersion] = useState(0);
  const bump = useCallback(() => setVersion(v => v + 1), []);

  // The shell's Create/Alter list arrives with ?open=<id>: open that form once, and take the word off the address.
  useEffect(() => {
    const open = query.get('open');
    if (open && STATUTORY_ITEMS.some(i => i.id === open)) {
      setStatutory(open);
      setQuery(prev => { const next = new URLSearchParams(prev); next.delete('open'); return next; }, { replace: true });
    }
  }, [query, setQuery]);

  const ctx = useMemo(() => ({
    me, book, can, setBook, version, bump,
    drill: (title, ids, documents) => setDrillState({ title, ids, documents }),
    openVoucher: id => setVoucherId(id),
    openStatutory: id => setStatutory(id),
    // Another tab of the page (the GST returns' link bars point to Connectors while the link is off).
    openTab: key => { if (TAB_KEYS.includes(key)) go(key); },
  }), [me, book, can, setBook, version, bump, go]);
  // A tab hands the page its documents map when it drills, so the list can name the vouchers.
  const [documents, setDocuments] = useState({});
  const ctxWithDocs = useMemo(() => ({
    ...ctx, documents, setDocuments,
    drill: (title, ids, docs) => setDrillState({ title, ids, documents: docs ?? documents }),
  }), [ctx, documents]);

  const keys = [
    ...COMPLIANCE_TABS.map((t, i) => ({ key: `Alt+${i + 1}`, label: t.label, run: () => go(t.key) })),
    { key: 'Ctrl+Alt+S', label: 'Statutory masters & details', run: () => setPalette(true), bar: true },
  ];
  useGaHotkeys(keys, { scope: 'Compliance' });

  return (
    <ComplianceContext.Provider value={ctxWithDocs}>
      <div>
        <div className="no-print"><PageHeader title="Compliance" subtitle={`${book.name} · tax rules, the calendar and returns data — prepared here, filed on the government portal`}
          actions={<Button variant="secondary" size="sm" onClick={() => setPalette(true)}>Statutory masters & details (Ctrl+Alt+S)</Button>} /></div>
        <Letterhead book={book} title={`Compliance · ${COMPLIANCE_TABS.find(t => t.key === tab)?.label ?? ''}`}
          subtitle="Prepared by General Accounting — filing is done on the government portal" />
        <div className="no-print">
          <Tabs tabs={COMPLIANCE_TABS} active={tab} onChange={go} />
        </div>
        {tab === 'calendar' && <CalendarTab />}
        {tab === 'rules' && <RulesTab />}
        {tab === 'tax-codes' && <TaxCodesTab />}
        {tab === 'gst' && <GstTab />}
        {tab === 'itc' && <ItcTab />}
        {tab === 'tds' && <TdsTab />}
        {tab === 'connectors' && <ConnectorsTab />}
        {tab === 'profile' && <ProfileTab />}
        <KeyBar bindings={keys.map(k => ({ ...k, bar: true }))} sticky={false} />

        <Statutory paletteOpen={palette} onClosePalette={() => setPalette(false)} open={statutory} onOpen={id => { setPalette(false); setStatutory(id); }}
          onClose={() => setStatutory(null)} onSaved={bump} />
        <Drawer open={Boolean(drillState)} onClose={() => setDrillState(null)} width="lg" title={drillState?.title}
          subtitle={drillState ? `${drillState.ids.length} ${drillState.ids.length === 1 ? 'voucher' : 'vouchers'} behind this figure` : null}>
          {drillState && <VoucherList ids={drillState.ids} documents={drillState.documents} />}
        </Drawer>
        {voucherId != null && (
          <VoucherDetail id={voucherId} me={me} book={book} setBook={setBook} onClose={() => setVoucherId(null)} onChanged={bump} onOpen={setVoucherId} />
        )}
      </div>
    </ComplianceContext.Provider>
  );
}
