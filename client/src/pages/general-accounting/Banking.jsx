// Banking: Cash and banking (design 2026-11-20 §8.5; master design §4 rows A, B2, B13, B14, B43, B44, B59, B60, C5). Props: { me, book, can,
// setBook, reloadMe }, as every page of the shell is given. Route: /general-accounting/banking/<tab> (master design §6), the tab one of
//
//   accounts        the book's bank and cash accounts (a person-held float among them) with their balances, what is open on each, and
//                   the bank and cash ledgers not registered yet; a cash float counted here
//   book            the cash book or bank book of an account: every posted entry, its running balance, cleared or not
//   transfers       money between the book's accounts (a contra, posted by the normal path)
//   statements      statements imported (CSV or Excel, columns mapped), and the matching of their lines to the books (Tally's keys)
//   reconciliation  the reconciliation as on a day (the BRS), completed and kept, with its history
//   cheques         the cheque register, post-dated cheques, cheque books, deposit slips and the cheque print layout
//   payments        the bank's bulk-payment file, its layout, the payees as the bank knows them, and the payment advice
//
// The account a tab is on lives in the URL (?account=), so a link, a reload and Back land where they should; a link that still says
// ?tab= opens that tab. Every voucher number on the page opens the voucher over it (its lines, approvals, actions) and every party's
// name opens the party's drawer; the page keeps its place underneath. A print view is this page with ?print=: the BRS, a cheque, a
// deposit slip, a payment advice, or a test print of the cheque layout.
import { useMemo, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { PageHeader, Tabs } from '../../components/ui.jsx';
import VoucherDetail from '../../components/general-accounting/VoucherDetail.jsx';
import PartyDrawer from '../../components/general-accounting/arap/PartyDrawer.jsx';
import { useGaCrumb } from '../../components/general-accounting/shell/ModuleHeader.jsx';
import { useGaShell } from '../../components/general-accounting/shell/context.js';
import { BankLinks, useBankAccounts } from '../../components/general-accounting/banking/parts.jsx';
import AccountsTab from '../../components/general-accounting/banking/AccountsTab.jsx';
import BookTab from '../../components/general-accounting/banking/BookTab.jsx';
import TransfersTab from '../../components/general-accounting/banking/TransfersTab.jsx';
import StatementsTab from '../../components/general-accounting/banking/StatementsTab.jsx';
import ReconciliationTab from '../../components/general-accounting/banking/ReconciliationTab.jsx';
import ChequesTab from '../../components/general-accounting/banking/ChequesTab.jsx';
import PaymentsTab from '../../components/general-accounting/banking/PaymentsTab.jsx';
import { BankPrint } from '../../components/general-accounting/banking/Prints.jsx';
import { useGaPeriod } from '../../lib/general-accounting/period.js';
import { gaQueryWith } from '../../lib/general-accounting/page.js';
import { GA_BANKING_TABS, gaBankingPath, gaBankingTab } from '../../lib/general-accounting/banking.js';

const SUBTITLE = {
  accounts: 'bank accounts, cash and the floats people hold',
  book: 'every entry of an account, its running balance, and whether the bank has passed it',
  transfers: 'money moved between the accounts',
  statements: 'bank statements imported and matched to the books',
  reconciliation: 'the books against the statement, as on a day',
  cheques: 'cheques issued and received, post-dated cheques, cheque books and paying-in slips',
  payments: "the bank's bulk-payment file and the advice to each payee",
};

export default function Banking({ me, book, can, setBook }) {
  const { pathname } = useLocation();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const shell = useGaShell();
  const { date: today } = useGaPeriod();
  const tab = gaBankingTab(pathname, params);
  const change = updates => setParams(previous => gaQueryWith(previous, updates), { replace: true });
  const bank = useBankAccounts(book, today);
  const wanted = /^\d+$/.test(params.get('account') ?? '') ? Number(params.get('account')) : null;
  const accounts = bank.accounts;
  const inBook = wanted != null && (accounts == null || accounts.some(a => a.id === wanted)) ? wanted : null;
  const firstBank = accounts?.find(a => a.active && a.kind === 'bank')?.id ?? accounts?.find(a => a.active)?.id ?? null;
  const account = inBook ?? firstBank;
  const setAccount = id => change({ account: id });
  // Another tab, keeping the account (and anything the caller adds: an open import, a day).
  const openTab = (key, extra = {}) => {
    const query = new URLSearchParams();
    const keep = extra.account ?? account;
    if (keep != null) query.set('account', String(keep));
    for (const [k, v] of Object.entries(extra)) if (k !== 'account' && v != null && v !== '') query.set(k, String(v));
    navigate(gaBankingPath(key, query));
  };

  const [voucherId, setVoucherId] = useState(null);
  const [partyId, setPartyId] = useState(null);
  const links = useMemo(() => ({ openVoucher: id => setVoucherId(id), openParty: id => setPartyId(id) }), []);
  const label = GA_BANKING_TABS.find(t => t.key === tab)?.label ?? 'Banking';
  useGaCrumb(`Banking · ${label}`);

  const props = { me, book, can, accounts, accountList: bank.list, accountsFailed: bank.failed, reloadAccounts: bank.reload, account, setAccount, openTab, today };
  const print = params.get('print');

  return (
    <BankLinks value={links}>
      {print ? <BankPrint {...props} kind={print} params={params} onBack={() => change({ print: null, recon: null, cheque: null, slip: null, voucher: null })} /> : (
        <div>
          <PageHeader title="Banking" subtitle={`${book.name} · ${SUBTITLE[tab]}`} />
          <div className="no-print">
            <Tabs tabs={GA_BANKING_TABS} active={tab} onChange={key => { if (key !== tab) openTab(key); }} />
          </div>
          {tab === 'accounts' && <AccountsTab {...props} />}
          {tab === 'book' && <BookTab {...props} />}
          {tab === 'transfers' && <TransfersTab {...props} />}
          {tab === 'statements' && <StatementsTab {...props} />}
          {tab === 'reconciliation' && <ReconciliationTab {...props} />}
          {tab === 'cheques' && <ChequesTab {...props} />}
          {tab === 'payments' && <PaymentsTab {...props} />}
        </div>
      )}
      {voucherId != null && (
        <VoucherDetail id={voucherId} me={me} book={book} setBook={setBook} onClose={() => setVoucherId(null)}
          onChanged={() => bank.reload()} onOpen={id => setVoucherId(id)}
          onEdit={() => { const id = voucherId; setVoucherId(null); shell.open(`vouchers?voucher=${id}`); }} />
      )}
      {partyId != null && (
        <PartyDrawer book={book} can={can} partyId={partyId} asOn={today} onClose={() => setPartyId(null)}
          onAction={(what, id) => {
            setPartyId(null);
            if (what === 'statement') shell.open(`reports/ledger?ledger=${id}`);
            else if (what === 'receipt' || what === 'payment') shell.open(`vouchers/new/${what}`);
            else shell.open(what === 'purchase_bill' ? 'payables' : 'receivables');
          }} />
      )}
    </BankLinks>
  );
}
