// The consolidated statements (master design row C1): the trial balance, the profit and loss account and the balance sheet of every book
// this login reads, side by side — a column per book, their total, the eliminations entered by hand, and the consolidated figure — and the
// elimination adjustments themselves. "Consolidated view — eliminations are manual": nothing here is posted to any book.
//
// Drawn as the Reports page's Consolidated tab (S6 finds this file: components/general-accounting/*/Consolidated.jsx), with that page's
// props { book, from, to, onPeriod, can, … }, and as the page /general-accounting/consolidation (pages/general-accounting/Consolidation.jsx),
// which also hands it setBook. The year-end closing journals are left out of the year's profit and loss (they move the result, tag
// 'yearend'); the balance sheet carries them, with the profit not yet closed on the liabilities side, so every column balances.
//
// Every figure drills (master §8 item 8): a book's figure on a ledger opens that ledger's statement for the period in a drawer (the
// statement asks the ledger's own book, so any book this login reads opens); a book's figure on a group opens that book's ledgers in it;
// an elimination opens the adjustment lines behind it. From a drawer, "Open in <book>" goes to that book's own report.
//
//   GET  /general-accounting/consolidation?from&to                        the view
//   POST /general-accounting/consolidation/adjustments  ·  …/:id/void      an adjustment made, or voided with a reason (enter)
//   POST /general-accounting/consolidation/export                          Excel or CSV, or a print recorded (export on every book)
//
// Keys: F2 the period, Ctrl+E Excel, Ctrl+P print, Alt+C a new adjustment (in the Eliminations tab too), Alt+1 … Alt+4 the four tabs.
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { FileSpreadsheet, Printer, Download, Plus } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, DataTable, SubTabs, useToast } from '../../ui.jsx';
import { ReasonDialog } from '../VoucherDetail.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import { Chip } from '../SetupParts.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { PeriodDialog, gaDownload } from '../reports/reportKit.jsx';
import Drawer from '../shell/Drawer.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import { useGaCrumb } from '../shell/ModuleHeader.jsx';
import { Amount, Skeletons, useCoreRead } from './CoreParts.jsx';
import EliminationForm from './EliminationForm.jsx';
import { useGaHotkeys, gaOverlayOpen } from '../../../lib/general-accounting/hotkeys.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaUnsorted } from '../../../lib/general-accounting/reports.js';
import { gaDateText } from '../../../lib/general-accounting/voucher.js';
import { GA_CONSOLIDATION_LABEL, GA_CONSOLIDATION_STATEMENTS } from '../../../lib/general-accounting/core.js';

const TABS = [...GA_CONSOLIDATION_STATEMENTS, { key: 'elims', label: 'Eliminations' }];
const free = () => !gaOverlayOpen();

export default function Consolidated({ book, from, to, onPeriod, can, setBook, version = 0 }) {
  useGaCrumb('Consolidated');
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const navigate = useNavigate();
  const [tab, setTab] = useState('tb');
  const [periodOpen, setPeriodOpen] = useState(false);
  const [drawer, setDrawer] = useState(null);        // { kind: 'ledger' | 'group' | 'elim' | 'adjustment', … }
  const [making, setMaking] = useState(false);
  const [voiding, setVoiding] = useState(null);
  const [busy, setBusy] = useState(null);
  const url = from && to ? `/general-accounting/consolidation?${new URLSearchParams({ from, to })}` : null;
  const { data, failed, reload } = useCoreRead(url, version);
  const books = data?.books ?? [];
  const mayExport = book?.can_export === true;
  const drcr = tab === 'tb';

  const exportAs = async format => {
    if (busy || !data) return;
    setBusy(format);
    try {
      if (format === 'print') {
        await api.post('/general-accounting/consolidation/export', { from, to, format: 'print', statement: tab === 'elims' ? 'all' : tab });
        window.print();
      } else {
        const name = await gaDownload('/general-accounting/consolidation/export', { from, to, format, statement: 'all' });
        toast.success(`${name} downloaded`);
      }
    } catch (e) {
      if (!e?.data) toast.error(e?.message || 'The export could not be made.');
    } finally { setBusy(null); }
  };

  const keys = [
    onPeriod && { key: 'F2', label: 'Period', bar: true, when: free, run: () => setPeriodOpen(true) },
    mayExport && { key: 'Ctrl+E', label: 'Excel', bar: true, when: () => free() && Boolean(data), run: () => exportAs('xlsx') },
    mayExport && { key: 'Ctrl+P', label: 'Print', bar: true, when: () => free() && Boolean(data), run: () => exportAs('print') },
    can?.('enter') && { key: 'Alt+C', label: 'New adjustment', bar: true, when: () => free() && Boolean(data), run: () => setMaking(true) },
    ...TABS.map((t, i) => ({ key: `Alt+${i + 1}`, label: t.label, when: free, run: () => setTab(t.key) })),
  ].filter(Boolean);
  useGaHotkeys(keys, { scope: 'Consolidated' });

  const rows = data && tab !== 'elims' ? data[tab].rows : [];
  // The ledgers a group holds in one book: the rows below it, deeper than it, until the next row at its depth or above.
  const ledgersUnder = (groupRow, bookId) => {
    const at = rows.indexOf(groupRow);
    const out = [];
    for (let i = at + 1; i < rows.length; i += 1) {
      const r = rows[i];
      if (r.kind !== 'ledger' && r.kind !== 'group') break;
      if (r.depth <= groupRow.depth) break;
      if (r.kind === 'ledger' && r.members[bookId] != null && (r.values.by_book[bookId] ?? 0) !== 0) out.push(r);
    }
    return out;
  };
  const openCell = (row, bookId) => {
    const b = books.find(x => x.id === bookId);
    if (row.kind === 'ledger' && row.members[bookId] != null) setDrawer({ kind: 'ledger', book: b, ledgerId: row.members[bookId], name: row.name });
    else if (row.kind === 'group') setDrawer({ kind: 'group', book: b, row, ledgers: ledgersUnder(row, bookId) });
  };
  const openElim = row => {
    const lines = (data?.adjustments ?? []).filter(a => a.in_view).flatMap(a => a.lines.filter(l => row.members?.[l.book_id] === l.ledger_id).map(l => ({ ...l, adjustment: a })));
    setDrawer({ kind: 'elim', row, lines });
  };

  const cell = (row, value, onOpen) => {
    if (row.kind === 'heading') return null;
    const strong = row.kind === 'group' || row.kind === 'total';
    const shown = <Amount paise={value} drcr={drcr} zero={row.kind === 'total'} strong={strong} />;
    return onOpen && value ? <button type="button" className="tabular-nums hover:underline" onClick={onOpen}>{shown}</button> : shown;
  };
  const columns = gaUnsorted([
    { key: 'name', label: 'Particulars', card: 'title', render: r => {
      if (r.kind === 'heading') return <span className="text-[11px] font-bold uppercase tracking-[0.08em] text-[#86868B]">{r.name}</span>;
      const pad = { paddingLeft: `${(r.depth ?? 0) * 1.1}rem` };
      if (r.kind === 'ledger') return <span style={pad} className="block break-words font-medium text-[#1D1D1F]">{r.name}</span>;
      return <span style={pad} className={`block break-words ${r.kind === 'total' ? 'font-extrabold' : 'font-semibold'}`}>{r.name}</span>;
    } },
    ...books.map(b => ({
      key: `b${b.id}`, label: b.code, align: 'right', card: 'metric',
      render: r => cell(r, r.values?.by_book?.[b.id] ?? null, r.kind === 'ledger' || r.kind === 'group' ? () => openCell(r, b.id) : null),
    })),
    { key: 'total', label: 'Total', align: 'right', card: 'metric', render: r => cell(r, r.values?.total ?? null) },
    { key: 'elim', label: 'Eliminations', align: 'right', card: 'metric', render: r => cell(r, r.values?.elim ?? null, r.kind === 'ledger' ? () => openElim(r) : null) },
    { key: 'consolidated', label: 'Consolidated', align: 'right', card: 'metric', render: r => cell(r, r.values?.consolidated ?? null) },
  ]);

  const adjColumns = gaUnsorted([
    { key: 'title', label: 'Adjustment', card: 'title', render: r => (
      <button type="button" className="text-left font-semibold text-brand-600 hover:underline" onClick={() => setDrawer({ kind: 'adjustment', adjustment: r })}>{r.title}</button>
    ) },
    { key: 'period', label: 'Period', card: 'subtitle', render: r => `${gaDateText(r.period_from)} to ${gaDateText(r.period_to)}` },
    { key: 'books', label: 'Books', card: 'detail', render: r => [...new Set(r.lines.map(l => l.book_code))].join(', ') },
    { key: 'total_paise', label: 'Amount', align: 'right', card: 'metric', render: r => <Amount paise={r.total_paise} /> },
    { key: 'status', label: '', card: 'detail', render: r => (r.status === 'void' ? <Chip tone="muted" title={r.void_reason}>Void</Chip>
      : r.in_view ? <Chip tone="good">In this view</Chip> : <Chip tone="neutral">Another period</Chip>) },
  ]);

  const voidIt = async reason => {
    try {
      await api.post(`/general-accounting/consolidation/adjustments/${voiding.id}/void`, { reason });
    } catch (e) { noAnswer(e); throw e; }
    toast.success('The adjustment is void: it leaves the view, and stays on record with your reason.');
    setVoiding(null);
    setDrawer(null);
    await reload();
  };
  // A book's own report, from a drawer: the shell switches to that book first when this screen was handed setBook.
  const openInBook = (b, path) => {
    if (b.id === book.id) { navigate(path); return; }
    if (typeof setBook === 'function' && setBook(b.id)) { navigate(path); return; }
    toast.info(`Switch to ${b.name} (F3) to open its reports.`);
  };

  const statement = data && tab !== 'elims' ? data[tab] : null;
  return (
    <div>
      <header className="mb-4 hidden border-b-2 border-[#1D1D1F] pb-3 print:block">
        <div className="text-xl font-extrabold tracking-[-0.02em] text-[#1D1D1F]">{GA_CONSOLIDATION_LABEL}</div>
        <div className="text-sm text-[#515154]">{books.map(b => b.name).join(' · ')} · {from && to ? `${gaDateText(from)} to ${gaDateText(to)}` : ''}</div>
      </header>
      <div className="no-print mb-3 flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-extrabold tracking-[-0.02em] text-[#1D1D1F]">Consolidated statements</h2>
          <p className="text-sm text-[#6E6E73]">
            {books.length ? books.map(b => b.code).join(' + ') : '…'} · {from && to ? `${gaDateText(from)} to ${gaDateText(to)}` : ''}
            {onPeriod && <> · <button type="button" className="font-semibold text-brand-600 hover:underline" onClick={() => setPeriodOpen(true)}>change (F2)</button></>}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Chip tone="amber">{GA_CONSOLIDATION_LABEL}</Chip>
          {mayExport && data && (
            <>
              <Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={() => exportAs('xlsx')} title="Ctrl+E"><FileSpreadsheet size={14} /> Excel</Button>
              <Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={() => exportAs('csv')}><Download size={14} /> CSV</Button>
              <Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={() => exportAs('print')} title="Ctrl+P"><Printer size={14} /> Print</Button>
            </>
          )}
        </div>
      </div>
      <div className="no-print mb-3">
        <SubTabs views={TABS.map(t => ({ key: t.key, label: t.label }))} active={tab} onChange={setTab} />
      </div>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the consolidated view" onRetry={reload} />
      {!data && !failed && <Skeletons rows={10} />}
      {data && books.length === 1 && (
        <p className="no-print mb-2 text-xs text-[#6E6E73]">This login reads one book, so the view holds that book alone.</p>
      )}
      {data && statement && (
        <>
          <DataTable rows={statement.rows} columns={columns} serialNumber={false} getRowId={r => r.key}
            rowClass={r => (r.kind === 'total' ? 'font-bold' : r.kind === 'heading' ? 'bg-white/40' : '')}
            empty={`Nothing posted in these books ${tab === 'pl' ? 'in this period' : `up to ${gaDateText(to)}`}.`} />
          <ul className="mt-2 space-y-0.5 text-xs text-[#6E6E73]">
            {tab === 'tb' && <li>A balance is Dr when positive and Cr when negative. A ledger two books share sits on one row; its total nets there first.</li>}
            {tab === 'pl' && <li>Income and expense of the period. The year-end closing journals are left out: they move a year's result into the Profit &amp; Loss A/c, and are no income or expense of it.</li>}
            {tab === 'bs' && <li>Capital and liabilities are credit balances shown positive; assets debit balances. The profit not yet closed is every income and expense ledger's balance as at {gaDateText(to)}.</li>}
            <li>A book's figure opens what is behind it; an elimination opens its adjustment lines.</li>
          </ul>
        </>
      )}
      {data && tab === 'elims' && (
        <div>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-[#6E6E73]">Adjustments entered by hand. One is shown in a view whose period holds its own; none is ever posted to a book.</p>
            {can?.('enter') && <Button size="sm" onClick={() => setMaking(true)}><Plus size={14} /> New adjustment</Button>}
          </div>
          <DataTable rows={data.adjustments} columns={adjColumns} serialNumber={false} getRowId={r => r.id}
            rowClass={r => (r.status === 'void' ? 'opacity-60' : '')} empty="No elimination adjustment yet." />
        </div>
      )}
      <KeyBar bindings={keys} />

      <PeriodDialog open={periodOpen} from={from} to={to} onAccept={p => onPeriod?.(p)} onClose={() => setPeriodOpen(false)} />
      {making && data && <EliminationForm view={data} onClose={() => setMaking(false)} onSaved={async () => { setMaking(false); setTab('elims'); await reload(); }} />}
      {voiding && (
        <ReasonDialog title={`Void "${voiding.title}"?`} confirmLabel="Void" label="Why?"
          intro="It leaves every consolidated view and stays on record, marked void with your reason. It was never posted, so no book changes."
          onSubmit={voidIt} onClose={() => setVoiding(null)} />
      )}
      {drawer?.kind === 'ledger' && (
        <LedgerDrawer drawer={drawer} from={from} to={to} onClose={() => setDrawer(null)}
          onOpenInBook={() => openInBook(drawer.book, `/general-accounting/reports/ledger?${new URLSearchParams({ ledger: String(drawer.ledgerId), from, to })}`)} />
      )}
      {drawer?.kind === 'group' && (
        <Drawer open onClose={() => setDrawer(null)} title={`${drawer.row.name} · ${drawer.book.code}`} subtitle={drawer.book.name} width="lg"
          footer={<Button variant="secondary" onClick={() => openInBook(drawer.book, `/general-accounting/reports/trial-balance?${new URLSearchParams({ from, to })}`)}>Open {drawer.book.code}&apos;s trial balance</Button>}>
          {drawer.ledgers.length === 0 && <p className="text-sm text-[#6E6E73]">No ledger of {drawer.book.code} in it has a figure.</p>}
          <ul className="space-y-1">
            {drawer.ledgers.map(r => (
              <li key={r.key}>
                <button type="button" onClick={() => setDrawer({ kind: 'ledger', book: drawer.book, ledgerId: r.members[drawer.book.id], name: r.name })}
                  className="flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-sm hover:bg-[#1D1D1F]/[0.04]">
                  <span className="font-medium text-[#1D1D1F]">{r.name}</span>
                  <Amount paise={r.values.by_book[drawer.book.id]} drcr={drcr} />
                </button>
              </li>
            ))}
          </ul>
        </Drawer>
      )}
      {drawer?.kind === 'elim' && (
        <Drawer open onClose={() => setDrawer(null)} title={`Eliminations · ${drawer.row.name}`} subtitle="Adjustment lines on this row, in this view" width="lg">
          {drawer.lines.length === 0 && <p className="text-sm text-[#6E6E73]">No adjustment line is on this row in this view.</p>}
          <ul className="space-y-2">
            {drawer.lines.map(l => (
              <li key={`${l.adjustment.id}:${l.line_no}`} className="rounded-xl border border-[#1D1D1F]/[0.06] bg-white/60 px-3 py-2 text-sm">
                <button type="button" className="font-semibold text-brand-600 hover:underline" onClick={() => setDrawer({ kind: 'adjustment', adjustment: l.adjustment })}>{l.adjustment.title}</button>
                <div className="mt-0.5 flex items-center justify-between gap-2 text-xs text-[#6E6E73]">
                  <span>{l.book_code} · {l.ledger_name}{l.narration ? ` · ${l.narration}` : ''}</span>
                  <span className="tabular-nums">{l.debit_paise ? `Dr ${gaFormatINR(l.debit_paise)}` : `Cr ${gaFormatINR(l.credit_paise)}`}</span>
                </div>
              </li>
            ))}
          </ul>
        </Drawer>
      )}
      {drawer?.kind === 'adjustment' && (
        <Drawer open onClose={() => setDrawer(null)} title={drawer.adjustment.title} width="lg"
          subtitle={`${gaDateText(drawer.adjustment.period_from)} to ${gaDateText(drawer.adjustment.period_to)} · by ${drawer.adjustment.created_by}${drawer.adjustment.status === 'void' ? ` · void: ${drawer.adjustment.void_reason}` : ''}`}
          footer={drawer.adjustment.status === 'active' && can?.('enter') ? <Button variant="danger" onClick={() => setVoiding(drawer.adjustment)}>Void</Button> : null}>
          <table className="w-full text-sm">
            <thead><tr className="text-left text-[10px] font-bold uppercase tracking-wide text-[#86868B]"><th className="pb-1">Book</th><th className="pb-1">Ledger</th><th className="pb-1 text-right">Debit</th><th className="pb-1 text-right">Credit</th></tr></thead>
            <tbody>
              {drawer.adjustment.lines.map(l => (
                <tr key={l.line_no} className="border-t border-[#1D1D1F]/[0.05]">
                  <td className="py-1.5">{l.book_code}</td>
                  <td className="py-1.5">{l.ledger_name}{l.narration && <span className="block text-xs text-[#6E6E73]">{l.narration}</span>}</td>
                  <td className="py-1.5 text-right"><Amount paise={l.debit_paise} /></td>
                  <td className="py-1.5 text-right"><Amount paise={l.credit_paise} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          {drawer.adjustment.notes && <p className="mt-3 text-xs text-[#6E6E73]">{drawer.adjustment.notes}</p>}
          <p className="mt-3 text-[11px] text-[#86868B]">Never posted to a book. A void adjustment stays on record and leaves every view.</p>
        </Drawer>
      )}
    </div>
  );
}

// One book's ledger, for the period, in a drawer: its opening, its entries and its closing (GET /general-accounting/reports/ledger, which
// asks the ledger's own book: any book this login reads opens).
function LedgerDrawer({ drawer, from, to, onClose, onOpenInBook }) {
  const { data, failed, reload } = useCoreRead(`/general-accounting/reports/ledger?${new URLSearchParams({ ledger: String(drawer.ledgerId), from, to })}`);
  const entries = useMemo(() => data?.entries ?? [], [data]);
  return (
    <Drawer open onClose={onClose} title={`${drawer.name} · ${drawer.book.code}`} subtitle={`${drawer.book.name} · ${gaDateText(from)} to ${gaDateText(to)}`} width="xl"
      footer={<Button variant="secondary" onClick={onOpenInBook}>Open in {drawer.book.code}&apos;s reports</Button>}>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the ledger" onRetry={reload} />
      {!data && !failed && <Skeletons rows={6} />}
      {data && (
        <>
          <div className="mb-2 flex flex-wrap gap-2 text-xs">
            <Chip tone="neutral">Opening {gaFormatINR(data.opening_paise, { drcr: true })}</Chip>
            <Chip tone="neutral">Dr {gaFormatINR(data.total_debit_paise)} · Cr {gaFormatINR(data.total_credit_paise)}</Chip>
            <Chip tone="info">Closing {gaFormatINR(data.closing_paise, { drcr: true })}</Chip>
          </div>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[10px] font-bold uppercase tracking-wide text-[#86868B]">
                <th className="pb-1">Date</th><th className="pb-1">Voucher</th><th className="pb-1">Particulars</th><th className="pb-1 text-right">Debit</th><th className="pb-1 text-right">Credit</th><th className="pb-1 text-right">Balance</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e, i) => (
                <tr key={`${e.voucher_id}:${i}`} className="border-t border-[#1D1D1F]/[0.05] align-top">
                  <td className="whitespace-nowrap py-1.5 pr-2">{gaDateText(e.voucher_date)}</td>
                  <td className="whitespace-nowrap py-1.5 pr-2 font-mono text-xs">{e.number}</td>
                  <td className="py-1.5 pr-2">{e.against || e.narration || ''}</td>
                  <td className="py-1.5 text-right"><Amount paise={e.debit_paise} /></td>
                  <td className="py-1.5 text-right"><Amount paise={e.credit_paise} /></td>
                  <td className="whitespace-nowrap py-1.5 text-right"><Amount paise={e.balance_paise} drcr zero /></td>
                </tr>
              ))}
            </tbody>
          </table>
          {entries.length === 0 && <p className="py-4 text-center text-sm text-[#6E6E73]">No entry in the period.</p>}
        </>
      )}
    </Drawer>
  );
}
