// Fixed assets (S10, master design rows B39–B41): the asset register, book depreciation runs, income-tax depreciation by block, and sale
// or discard. Route: /general-accounting/assets/* (the shell finds this page by name). Props: { me, book, can, setBook, reloadMe }.
//
//   /general-accounting/assets                 Register      every asset as at a day, and the register against the ledgers
//   /general-accounting/assets/additions       Additions     posted debits on fixed-asset ledgers, to register
//   /general-accounting/assets/depreciation    Depreciation  a run for a period (one draft journal) and every run
//   /general-accounting/assets/disposals       Disposals     sales and discards with their profit or loss
//   /general-accounting/assets/schedule        Reports       the book depreciation schedule; additions and disposals
//   /general-accounting/assets/tax             Income tax    the block schedule of a tax year, its rules and openings
//   /general-accounting/assets/categories      Categories    the book's depreciation policy, a kind of asset at a time
//   …?asset=<id>                               that asset, in the drawer on the right
//   …?voucher=<id>                             that journal, over the page (its submit, approval and posting are the voucher's own)
//   …?new=asset                                the register form, open (for a link from the shell's Create list)
//
// Master §8: one job per tab; keys on screen (the bar at the foot for the verbs, the rail on the right for the rest); modals to create and
// alter; a drawer for an asset; every code, voucher number and amount a link. The page keeps its place, filters and scroll underneath.
// Nothing here posts: a run and a disposal make DRAFT journals, which go into the books by the normal submit and approval.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { PageHeader, Tabs } from '../../components/ui.jsx';
import VoucherDetail from '../../components/general-accounting/VoucherDetail.jsx';
import ActionRail from '../../components/general-accounting/shell/ActionRail.jsx';
import KeyBar from '../../components/general-accounting/shell/KeyBar.jsx';
import RelatedDrawer, { useGaRelated } from '../../components/general-accounting/shell/RelatedDrawer.jsx';
import { useGaCrumb } from '../../components/general-accounting/shell/ModuleHeader.jsx';
import AdditionsTab from '../../components/general-accounting/assets/AdditionsTab.jsx';
import AssetDrawer from '../../components/general-accounting/assets/AssetDrawer.jsx';
import AssetForm from '../../components/general-accounting/assets/AssetForm.jsx';
import CategoriesTab from '../../components/general-accounting/assets/CategoriesTab.jsx';
import DepreciationTab from '../../components/general-accounting/assets/DepreciationTab.jsx';
import DisposalsTab from '../../components/general-accounting/assets/DisposalsTab.jsx';
import RegisterTab from '../../components/general-accounting/assets/RegisterTab.jsx';
import ScheduleTab from '../../components/general-accounting/assets/ScheduleTab.jsx';
import TaxTab from '../../components/general-accounting/assets/TaxTab.jsx';
import { useAssetCategories, useBookDimensions } from '../../components/general-accounting/assets/AssetParts.jsx';
import { gaOverlayOpen, useGaHotkeys } from '../../lib/general-accounting/hotkeys.js';
import { gaQueryWith } from '../../lib/general-accounting/page.js';

export const GA_ASSET_TABS = Object.freeze([
  Object.freeze({ key: 'register', label: 'Register', path: '' }),
  Object.freeze({ key: 'additions', label: 'Additions', path: 'additions' }),
  Object.freeze({ key: 'depreciation', label: 'Depreciation', path: 'depreciation' }),
  Object.freeze({ key: 'disposals', label: 'Disposals', path: 'disposals' }),
  Object.freeze({ key: 'schedule', label: 'Reports', path: 'schedule' }),
  Object.freeze({ key: 'tax', label: 'Income tax', path: 'tax' }),
  Object.freeze({ key: 'categories', label: 'Categories', path: 'categories' }),
]);

const tabOf = rest => {
  const first = String(rest ?? '').split('/').filter(Boolean)[0] ?? '';
  return GA_ASSET_TABS.find(t => t.path === first) ?? GA_ASSET_TABS[0];
};
const idOf = text => (/^\d{1,10}$/.test(text ?? '') ? Number(text) : null);

export default function Assets({ me, book, can, setBook }) {
  const navigate = useNavigate();
  const tab = tabOf(useParams()['*']);
  const [query, setQuery] = useSearchParams();
  const assetId = idOf(query.get('asset'));
  const voucherId = idOf(query.get('voucher'));
  const [version, setVersion] = useState(0);
  const [creating, setCreating] = useState(null);   // null: closed; {}: a new asset; { prefill }: from an addition
  const bump = useCallback(() => setVersion(n => n + 1), []);
  const { categories } = useAssetCategories(book.id, version);
  const dimensions = useBookDimensions(book.id);
  const related = useGaRelated();
  useGaCrumb(`Fixed assets · ${tab.label}`);

  const change = updates => setQuery(previous => gaQueryWith(previous, updates), { replace: false });
  const openAsset = id => change({ asset: id, voucher: null });
  const openVoucher = id => change({ voucher: id });
  const goTab = key => {
    const t = GA_ASSET_TABS.find(x => x.key === key);
    if (t && t.key !== tab.key) navigate(`/general-accounting/assets${t.path ? `/${t.path}` : ''}`);
  };
  const mayEnter = can('enter');
  const hasCategories = (categories ?? []).some(c => c.active);
  // ?new=asset (a link from the shell's Create list, say) opens the register form once the categories are in, and leaves the address.
  const asked = query.get('new') === 'asset';
  useEffect(() => {
    if (!asked || categories == null) return;
    if (mayEnter && hasCategories) setCreating({});
    change({ new: null });
  }, [asked, categories]); // eslint-disable-line react-hooks/exhaustive-deps
  const keys = useMemo(() => [
    { key: 'Alt+C', label: 'Register an asset', run: () => setCreating({}), when: () => mayEnter && hasCategories && tab.key === 'register' && !gaOverlayOpen(), rail: true, bar: true,
      show: tab.key === 'register' && mayEnter, hint: hasCategories ? undefined : 'Make a category first', group: 'Register' },
    { ...related.binding, group: 'Go to', bar: true },
  ], [mayEnter, hasCategories, tab.key, related.binding]);
  useGaHotkeys(keys, { scope: 'Fixed assets', enabled: !assetId && !voucherId && !creating });

  const relatedGroups = [
    { label: 'Fixed assets', items: GA_ASSET_TABS.filter(t => t.key !== tab.key).map(t => ({ label: t.label, to: `assets${t.path ? `/${t.path}` : ''}` })) },
    { label: 'The books', items: [
      { label: 'Trial Balance', to: 'reports/trial-balance' },
      ...(categories ?? []).flatMap(c => [
        { label: `Ledger: ${c.asset_ledger_name}`, hint: c.name, to: `reports/ledger?ledger=${c.asset_ledger_id}` },
        c.accum_ledger_id ? { label: `Ledger: ${c.accum_ledger_name}`, hint: c.name, to: `reports/ledger?ledger=${c.accum_ledger_id}` } : null,
      ]).filter(Boolean).filter((item, i, list) => list.findIndex(x => x.label === item.label) === i),
      { label: 'Tax rules (Compliance)', to: 'compliance/rules' },
    ] },
  ];

  const shared = { book, can, version, onOpenAsset: openAsset, onOpenVoucher: openVoucher, onChanged: bump };
  return (
    <div>
      <PageHeader title="Fixed assets" subtitle={`${book.name} · the register, book depreciation, income-tax blocks and disposals`} />
      <div className="no-print"><Tabs tabs={GA_ASSET_TABS} active={tab.key} onChange={goTab} /></div>
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_13rem]">
        <div className="min-w-0">
          {tab.key === 'register' && !hasCategories && categories && (
            <div className="ci-form-panel mb-4 text-sm text-slate-600">
              Before the first asset, make a category: how a kind of asset is depreciated and which ledgers its entries go to.
              {can('ledger') && <button type="button" className="ml-1 font-semibold text-[#0064D2] hover:underline" onClick={() => goTab('categories')}>Open Categories</button>}
            </div>
          )}
          {tab.key === 'register' && <RegisterTab {...shared} categories={categories} dimensions={dimensions} />}
          {tab.key === 'additions' && <AdditionsTab {...shared} onRegister={prefill => setCreating({ prefill })} />}
          {tab.key === 'depreciation' && <DepreciationTab {...shared} dimensions={dimensions} />}
          {tab.key === 'disposals' && <DisposalsTab {...shared} />}
          {tab.key === 'schedule' && <ScheduleTab {...shared} />}
          {tab.key === 'tax' && <TaxTab {...shared} />}
          {tab.key === 'categories' && <CategoriesTab {...shared} />}
        </div>
        <ActionRail scope={undefined} bindings={keys} title="Fixed assets" />
      </div>
      <KeyBar bindings={keys} />

      {creating && (
        <AssetForm book={book} categories={categories} dimensions={dimensions.dimensions} prefill={creating.prefill ?? null}
          onClose={() => setCreating(null)} onDone={asset => { setCreating(null); bump(); openAsset(asset.id); }} />
      )}
      <AssetDrawer book={book} can={can} id={assetId} categories={categories} dimensions={dimensions} version={version}
        onClose={() => change({ asset: null })} onChanged={bump} onOpenVoucher={openVoucher} onOpenAsset={openAsset} />
      <RelatedDrawer open={related.open} onClose={related.hide} title="Related to fixed assets" groups={relatedGroups} />
      {voucherId != null && (
        <VoucherDetail id={voucherId} me={me} book={book} setBook={setBook} onClose={() => change({ voucher: null })}
          onChanged={bump} onOpen={id => change({ voucher: id })} />
      )}
    </div>
  );
}
