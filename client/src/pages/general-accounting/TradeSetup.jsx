// TradeSetup: the invoicing masters — what General Accounting's own invoices are built and printed from (design docs/superpowers/specs/
// 2026-11-21-ga-own-invoicing-design.md §8.3, §8.4, §8.10; plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 21). Props:
// { me, book, can, setBook }, as every page of the shell is given. Opened from Create / Alter, Invoicing masters (cap `ledger`).
//
//   /general-accounting/trade-setup/items     Item HSN and units: a kind of ERP item's HSN/SAC, unit and UQC, and one item's own (ItemSettings)
//   /general-accounting/trade-setup/ledgers   Item posting ledgers: the rules, and the ledgers whose GST follows the goods (LedgerRules)
//   /general-accounting/trade-setup/invoice   Invoice settings: the bank details as printed, the terms and the declaration (InvoiceSettings)
//
// A login without `ledger` sees each and changes nothing. A party's addresses are the ledger's own, kept in its ledger form.
import { useNavigate, useParams } from 'react-router-dom';
import { PageHeader, Tabs } from '../../components/ui.jsx';
import ItemSettings from '../../components/general-accounting/trade/ItemSettings.jsx';
import LedgerRules from '../../components/general-accounting/trade/LedgerRules.jsx';
import InvoiceSettings from '../../components/general-accounting/trade/InvoiceSettings.jsx';
import { gaPath } from '../../lib/general-accounting/nav.js';

const TABS = [['items', 'Item HSN and units'], ['ledgers', 'Item posting ledgers'], ['invoice', 'Invoice settings']];

export default function TradeSetup({ book, can }) {
  const navigate = useNavigate();
  const asked = String(useParams()['*'] ?? '').split('/')[0];
  const tab = TABS.some(([key]) => key === asked) ? asked : 'items';
  const canEdit = can('ledger');
  return (
    <div>
      <PageHeader title="Invoicing masters" subtitle="What the book's own invoices are built and printed from." />
      <Tabs tabs={TABS.map(([key, label]) => ({ key, label }))} active={tab} onChange={key => navigate(gaPath(`trade-setup/${key}`))} />
      {tab === 'items' && <ItemSettings key={book.id} book={book} canEdit={canEdit} />}
      {tab === 'ledgers' && <LedgerRules key={book.id} book={book} canEdit={canEdit} />}
      {tab === 'invoice' && <InvoiceSettings key={book.id} book={book} canEdit={canEdit} />}
    </div>
  );
}
