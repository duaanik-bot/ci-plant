// ArapWorkspace: the Receivables and the Payables pages (design 2026-11-20 §8.2; master design §3 "Workspaces", §8). One frame for
// both sides: the page header with its new-entry actions and their keys, a row of figures (what is open, overdue, on account, net),
// the tabs, and over the page the drawers (a party's, an entry's), the entry forms (modals) and the print views.
//
//   Receivables  Invoices · Receipts · Open items · Ageing · Statements · Interest · Payment performance
//   Payables     Bills · Payments (waiting approval included) · Open items · Ageing · Statements · MSME · TDS certificates · Interest
//
// The tab lives in the URL (?tab=, or /receivables/<tab> once the shell routes receivables/*), and so does the statement's party
// (?party=), so a link, a reload and Back land where they should. Every party name opens its drawer and every number its entry's;
// the page underneath keeps its tab, filters and scroll.
//
// Keys (Tally's where Tally has one): F8 Sales · F6 Receipt · Alt+F6 Credit note on Receivables; F9 Purchase · F5 Payment · Alt+F5
// Debit note on Payables. Shown on the page's rail and on its buttons.
import { useMemo, useRef, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { Button, KpiCard, KpiRow, PageHeader, Tabs } from '../../ui.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaQueryWith } from '../../../lib/general-accounting/page.js';
import { GA_ARAP_SIDES, gaArapFyStart } from '../../../lib/general-accounting/arap.js';
import { ArapLinks, Kbd, useArapAsOn, useArapContext, useArapReport } from './ArapParts.jsx';
import { Ageing, DocumentList, OpenItems, Statement } from './ArapLists.jsx';
import { Interest, MsmePayables, Performance, TdsCertificates } from './ArapMore.jsx';
import PartyDrawer from './PartyDrawer.jsx';
import EntryDrawer, { AllocateDialog } from './EntryDrawer.jsx';
import { InvoicePrint, LetterPrint, StatementPrint } from './Prints.jsx';
import SalesInvoiceForm from './SalesInvoiceForm.jsx';
import CreditNoteForm from './CreditNoteForm.jsx';
import DebitNoteForm from './DebitNoteForm.jsx';
import PurchaseBillForm from './PurchaseBillForm.jsx';
import ReceiptForm from './ReceiptForm.jsx';
import PaymentForm from './PaymentForm.jsx';

const TABS = {
  receivable: [['invoices', 'Invoices'], ['receipts', 'Receipts'], ['open', 'Open items'], ['ageing', 'Ageing'], ['statements', 'Statements'],
    ['interest', 'Interest'], ['performance', 'Payment performance']],
  payable: [['bills', 'Bills'], ['payments', 'Payments'], ['open', 'Open items'], ['ageing', 'Ageing'], ['statements', 'Statements'], ['msme', 'MSME'],
    ['certificates', 'TDS certificates'], ['interest', 'Interest']],
};

function FormOf({ kind, ...props }) {
  if (kind === 'sales_invoice') return <SalesInvoiceForm {...props} />;
  if (kind === 'credit_note') return <CreditNoteForm {...props} />;
  if (kind === 'debit_note') return <DebitNoteForm {...props} side="receivable" />;
  if (kind === 'vendor_debit_note') return <DebitNoteForm {...props} side="payable" />;
  if (kind === 'purchase_bill') return <PurchaseBillForm {...props} />;
  if (kind === 'receipt') return <ReceiptForm {...props} />;
  if (kind === 'payment') return <PaymentForm {...props} />;
  return null;
}

export default function ArapWorkspace({ book, can, side }) {
  const conf = GA_ARAP_SIDES[side];
  const tabs = TABS[side];
  const { pathname } = useLocation();
  const [params, setParams] = useSearchParams();
  const change = updates => setParams(previous => gaQueryWith(previous, updates), { replace: true });
  const fromPath = pathname.replace(/\/+$/, '').split('/').slice(3)[0] ?? null;
  const wanted = params.get('tab') ?? fromPath;
  const tab = tabs.some(([key]) => key === wanted) ? wanted : tabs[0][0];

  const period = useGaPeriod();
  const firstAsOn = useArapAsOn(book);
  const [asOn, setAsOn] = useState(firstAsOn);
  const [docs, setDocs] = useState(() => ({ from: period.from, to: period.to }));
  const [perf, setPerf] = useState(() => ({ from: gaArapFyStart(firstAsOn), to: firstAsOn }));
  const [st, setSt] = useState(() => ({ from: gaArapFyStart(firstAsOn), to: firstAsOn }));
  const partyParam = /^\d+$/.test(params.get('party') ?? '') ? Number(params.get('party')) : null;
  const [version, setVersion] = useState(0);
  const bump = () => setVersion(n => n + 1);

  const [form, setForm] = useState(null);         // { kind, voucherId?, preset? }
  const [drawers, setDrawers] = useState([]);     // [{ type: 'party' | 'entry', id, n }]
  const [print, setPrint] = useState(null);       // { type: 'invoice' | 'statement' | 'letter', … }
  const [allocating, setAllocating] = useState(null);

  // The drawers stack in the order they opened (the shared Drawer: a later one is drawn over an earlier one, and Esc closes the top one).
  // A drawer opened again while it is lower in the stack is closed there and opened afresh on top: `n` gives it a new key, so it is
  // drawn last again, over the rest. One already on top stays as it is.
  const opened = useRef(0);
  const push = item => {
    const n = ++opened.current;
    const same = d => d.type === item.type && d.id === item.id;
    setDrawers(list => (list.length && same(list[list.length - 1]) ? list : [...list.filter(d => !same(d)), { ...item, n }]));
  };
  const pop = () => setDrawers(list => list.slice(0, -1));
  const links = useMemo(() => ({
    openParty: id => push({ type: 'party', id }),
    openEntry: id => push({ type: 'entry', id }),
    openForm: (kind, opts = {}) => setForm({ kind, ...opts }),
  }), []);

  // The figures above the tabs: the aging's totals as on the day.
  const { data: age } = useArapReport(`/general-accounting/arap/ageing?${new URLSearchParams({ book: String(book.id), side, as_on: asOn })}`, version);
  const t = age?.totals;
  const overdue = t ? t.open_paise - t.not_due_paise : null;
  const { ctx } = useArapContext(book.id, { date: asOn });

  const mayEnter = can('enter');
  const newKeys = conf.forms.filter(f => f.key).map(f => ({ key: f.key, label: `New ${f.label.toLowerCase()}`, run: () => setForm({ kind: f.kind }) }));
  useGaHotkeys(mayEnter && !form && !print ? newKeys.map(k => ({ ...k, inInputs: true })) : [], { scope: conf.title });
  // Esc on a print view goes back to the page it came from, not out of the page.
  useGaHotkeys([{ key: 'Esc', label: 'Back to the page', run: () => setPrint(null), inInputs: true }], { scope: 'Print view', enabled: Boolean(print) && !form });

  const onPartyAction = (what, partyId) => {
    if (what === 'statement') { setDrawers([]); change({ tab: 'statements', party: partyId }); return; }
    if (what === 'reminder' || what === 'confirmation') { setDrawers([]); setPrint({ type: 'letter', kind: what, partyId }); return; }
    setForm({ kind: what, preset: { party_ledger_id: partyId } });
  };
  const formDone = result => {
    setForm(null);
    bump();
    if (result?.voucher) push({ type: 'entry', id: result.voucher.id });
  };

  if (print) {
    const back = () => setPrint(null);
    return (
      <ArapLinks value={links}>
        {print.type === 'invoice' && <InvoicePrint voucherId={print.id} onBack={back} />}
        {print.type === 'statement' && <StatementPrint book={book} statement={print.statement} onBack={back} />}
        {print.type === 'letter' && <LetterPrint book={book} partyId={print.partyId} kind={print.kind} asOn={asOn} onBack={back} />}
      </ArapLinks>
    );
  }

  // Bounded in width so the page title keeps its room however many forms the side has: the buttons wrap instead.
  const actions = mayEnter ? (
    <div className="flex max-w-[15rem] flex-wrap justify-end gap-1.5 xl:max-w-[36rem]">
      {conf.forms.map((f, i) => (
        <Button key={f.kind} size="sm" variant={i === 0 ? 'primary' : 'secondary'} onClick={() => setForm({ kind: f.kind })}>
          <Plus size={14} /> {f.label}{f.key && <span className="ml-1 opacity-80"><Kbd>{f.key}</Kbd></span>}
        </Button>
      ))}
    </div>
  ) : null;

  return (
    <ArapLinks value={links}>
      <PageHeader title={conf.title} subtitle={`${book.name} · ${side === 'receivable' ? 'what customers owe, and what they paid' : 'what the business owes vendors, and what it paid'}`} actions={actions} />
      <KpiRow cols={4}>
        <KpiCard compact label="Open bills" value={t ? gaFormatINR(t.open_paise) : '—'} sub={`as on ${asOn}`} onClick={() => change({ tab: 'open' })} />
        <KpiCard compact label="Overdue" value={overdue != null ? gaFormatINR(overdue) : '—'} tone={overdue ? 'warn' : 'neutral'} sub="past the due date" onClick={() => change({ tab: 'ageing' })} />
        <KpiCard compact label="On account" value={t ? gaFormatINR(t.on_account_paise) : '—'} sub="advances and unallocated" onClick={() => change({ tab: 'open' })} />
        <KpiCard compact label="Net" value={t ? gaFormatINR(t.net_paise) : '—'} tone="info" sub={side === 'receivable' ? 'to collect' : 'to pay'} />
      </KpiRow>
      <Tabs tabs={tabs.map(([key, label]) => ({ key, label }))} active={tab} onChange={key => change({ tab: key === tabs[0][0] ? null : key })} />

      {(tab === 'invoices' || tab === 'receipts' || tab === 'bills' || tab === 'payments') && (
        <DocumentList book={book} side={side} list={tab} from={docs.from} to={docs.to} onPeriod={setDocs} today={period.date} version={version} />
      )}
      {tab === 'open' && <OpenItems book={book} side={side} asOn={asOn} onAsOn={setAsOn} version={version} onAllocate={mayEnter ? c => setAllocating(c) : null} />}
      {tab === 'ageing' && <Ageing book={book} side={side} asOn={asOn} onAsOn={setAsOn} defaultBuckets={ctx?.settings?.ageing_buckets} version={version} />}
      {tab === 'statements' && (
        <Statement book={book} side={side} partyId={partyParam} onParty={id => change({ party: id })} from={st.from} to={st.to} onPeriod={setSt} version={version}
          onPrint={statement => setPrint({ type: 'statement', statement })} onLetter={(kind, partyId) => setPrint({ type: 'letter', kind, partyId })} />
      )}
      {tab === 'interest' && <Interest book={book} can={can} side={side} asOn={asOn} onAsOn={setAsOn} version={version} />}
      {tab === 'performance' && <Performance book={book} side={side} from={perf.from} to={perf.to} onPeriod={setPerf} version={version} />}
      {tab === 'msme' && <MsmePayables book={book} asOn={asOn} onAsOn={setAsOn} version={version} />}
      {tab === 'certificates' && <TdsCertificates book={book} can={can} asOn={asOn} version={version} parties={ctx?.parties} tdsRules={ctx?.rules?.tds} />}

      {drawers.map(d => (d.type === 'party'
        ? <PartyDrawer key={`p${d.id}-${d.n}`} book={book} can={can} partyId={d.id} asOn={asOn} onClose={pop} onAction={onPartyAction} />
        : <EntryDrawer key={`e${d.id}-${d.n}`} book={book} can={can} voucherId={d.id} onClose={pop} onChanged={bump}
            onEdit={(kind, id) => setForm({ kind, voucherId: id })} onPrint={id => { setDrawers([]); setPrint({ type: 'invoice', id }); }} />))}
      {form && <FormOf kind={form.kind} book={book} can={can} voucherId={form.voucherId ?? null} preset={form.preset ?? null} onDone={formDone} />}
      {allocating && (
        <AllocateDialog book={book} voucherId={allocating.voucher_id} partyId={allocating.party_ledger_id} money={allocating.left_paise}
          onClose={() => setAllocating(null)} onDone={() => { setAllocating(null); bump(); }} />
      )}
    </ArapLinks>
  );
}
