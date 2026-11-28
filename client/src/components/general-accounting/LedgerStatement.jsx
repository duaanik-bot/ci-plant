// LedgerStatement: the Reports page's Ledger tab (spec §9.2). Props:
//   { book, can, ledgerId, onPickLedger, onOpenLedger, from, to, onPeriod, onVoucher, version }
//
// With no ledger chosen the tab is Tally's List of Ledgers, the whole page of it (LedgerList mode="page", design 2026-11-21 §C):
// every ledger of the book with its balance, the cursor in its search box, Enter opening the lit ledger's statement (onOpenLedger, a
// new step of the history, so Esc comes back to the list; onPickLedger where the page gives no such door). With a ledger chosen, its
// name sits in a "Change ledger" button that opens the same list in a dialog; a ledger picked there takes this one's place
// (onPickLedger).
//
// GET /general-accounting/reports/ledger?ledger&from&to. The ledger and the period live in the page's URL (?ledger&from&to), so a drill-down from
// the trial balance is a link that can be shared and Back returns to it. The opening, each posted line with the balance after it, and
// the closing (which is the trial balance's closing for the ledger as at `to`). A row is one posted line of the ledger: it opens its
// voucher (onVoucher).
//
// A running balance only means something in the order it was run, so NO column sorts (gaUnsorted). The opening and closing are the
// cards above the table. The export is the report frame's (reports/ReportFrame.jsx: audited, on the book's letterhead), whose file
// opens with the opening balance and ends with the closing.
//
// The ledger must be one of THIS book's. The book's ledgers are read (once a ledger is chosen) to say so, so a ?ledger= that is not among
// them (a pasted link, or the book switch used while a statement was open) is said so and not asked for; and an answer whose ledger
// belongs to another book is never drawn, whatever was asked, so a statement can never sit under the wrong book's name. Switched-off
// ledgers are offered here: they keep their history. A login limited to some departments gets a plain note instead of the list or a
// statement, and nothing is read: both are the whole book's, which the server refuses it.
import { useMemo, useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, BookOpen, ChevronsUpDown, Scale } from 'lucide-react';
import { DataTable, Field, KpiCard, KpiRow } from '../ui.jsx';
import LedgerList, { LedgerListClosed } from './LedgerList.jsx';
import { useBookLedgers } from './LedgerPicker.jsx';
import useReport from './useReport.js';
import { LoadNotice, PeriodFields } from './ReportParts.jsx';
import { gaLedgerAccess } from '../../lib/general-accounting/ledgerList.js';
import { gaFormatINR } from '../../lib/general-accounting/money.js';
import { useGaPeriod } from '../../lib/general-accounting/period.js';
import { gaDateText, gaTypeLabel } from '../../lib/general-accounting/voucher.js';
import {
  gaLedgerStatus, gaPeriodText, gaRangeProblem, gaReportEmpty, gaStatementBelongs, gaUnsorted,
} from '../../lib/general-accounting/reports.js';

// A login limited to some departments: the note in the tab's place, a ledger chosen or not, and nothing asked of the server (the ledgers
// and a statement are the whole book's, which it refuses such a login: ledgerList.js gaLedgerAccess, final review 2026-11-21).
export default function LedgerStatement(props) {
  const access = gaLedgerAccess(props.book);
  if (!access.open) return <LedgerListClosed mode="page" note={access.note} />;
  return <LedgerStatementOpen {...props} />;
}

function LedgerStatementOpen({ book, can, ledgerId, onPickLedger, onOpenLedger, from, to, onPeriod, onVoucher, version }) {
  const { date } = useGaPeriod();
  const [changing, setChanging] = useState(false);
  const chosen = ledgerId != null;
  // The list page reads its own ledgers (LedgerList): the statement reads them only to know the one asked for is this book's.
  const { ledgers, failed: listFailed } = useBookLedgers(book.id, { skip: !chosen });
  // Whether the ledger asked for is in this book (gaLedgerStatus): a statement is asked for only when it is.
  const status = gaLedgerStatus(ledgerId, ledgers, listFailed);

  const problem = gaRangeProblem(from, to);
  const url = status === 'in' && !problem
    ? `/general-accounting/reports/ledger?${new URLSearchParams({ ledger: String(ledgerId), from, to })}` : null;
  const { data, failed, reload } = useReport(url, version);
  // The answer's own ledger is the last word on whose it is.
  const statement = gaStatementBelongs(data, book.id) ? data : null;
  const elsewhere = status === 'elsewhere' || (data != null && statement == null);

  const rows = useMemo(() => (statement ? statement.entries.map((entry, _i) => ({ ...entry, _i })) : []), [statement]);

  if (!chosen) {
    return (
      <div>
        <div className="mb-3 flex flex-wrap items-end gap-2">
          <PeriodFields from={from} to={to} onChange={onPeriod} />
        </div>
        <LedgerList mode="page" book={book} can={can} on={date} from={from} to={to} onOpen={ledger => (onOpenLedger ?? onPickLedger)(ledger.id)} />
      </div>
    );
  }

  const name = statement?.ledger.name ?? (ledgers ?? []).find(l => l.id === ledgerId)?.name ?? null;
  const blocked = elsewhere ? `That ledger isn't in ${book.name}. Press Change ledger to choose one of its own.`
    : problem ? 'Choose a period that ends after it starts.' : undefined;

  const columns = gaUnsorted([
    { key: 'voucher_date', label: 'Date', card: 'metric', render: r => <span className="whitespace-nowrap">{gaDateText(r.voucher_date)}</span> },
    { key: 'number', label: 'Number', card: 'title', render: r => <span className="whitespace-nowrap font-semibold">{r.number || '—'}</span> },
    { key: 'voucher_type', label: 'Type', card: 'detail', render: r => gaTypeLabel(r.voucher_type) },
    { key: 'against', label: 'Against', card: 'subtitle', render: r => r.against || '—' },
    { key: 'narration', label: 'Narration', card: 'detail', export: r => r.narration || '',
      render: r => <span className="block max-w-[22rem] truncate" title={r.narration || ''}>{r.narration || <span className="text-gray-300">—</span>}</span> },
    { key: 'debit_paise', label: 'Debit', align: 'right', card: 'metric', render: r => (r.debit_paise > 0 ? gaFormatINR(r.debit_paise) : '') },
    { key: 'credit_paise', label: 'Credit', align: 'right', card: 'metric', render: r => (r.credit_paise > 0 ? gaFormatINR(r.credit_paise) : '') },
    { key: 'balance_paise', label: 'Balance', align: 'right', card: 'metric',
      render: r => <span className="font-semibold">{gaFormatINR(r.balance_paise, { drcr: true })}</span> },
  ]);

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-end gap-2">
        <Field label="Ledger" className="w-full sm:w-96">
          <button type="button" onClick={() => setChanging(true)} aria-label={`Change ledger${name ? ` (now ${name})` : ''}`}
            className="flex h-10 w-full items-center gap-2.5 rounded-xl border border-[#1D1D1F]/[0.10] bg-white/80 px-3 text-left text-sm transition-colors hover:bg-white focus:outline-none focus-visible:ring-4 focus-visible:ring-[#0064D2]/15">
            <BookOpen size={16} aria-hidden className="shrink-0 text-[#0064D2]" />
            <span className={`min-w-0 flex-1 truncate font-semibold ${name ? 'text-[#1D1D1F]' : 'text-[#86868B]'}`}>{name ?? (elsewhere ? 'Not a ledger of this book' : 'Loading…')}</span>
            <span className="flex shrink-0 items-center gap-1 text-xs font-semibold text-[#0064D2]">Change ledger<ChevronsUpDown size={14} aria-hidden /></span>
          </button>
        </Field>
        <PeriodFields from={from} to={to} onChange={onPeriod} />
      </div>

      <LoadNotice failed={failed} shown={Boolean(statement)} what="the statement" onRetry={reload} />

      {statement && (
        <>
          <div className="mb-3">
            <div className="break-words text-lg font-extrabold tracking-[-0.02em] text-[#1D1D1F]">{statement.ledger.name}</div>
            <div className="text-sm text-[#6E6E73]">{statement.ledger.group_name} · {gaPeriodText(from, to)}</div>
          </div>
          <KpiRow cols={4}>
            <KpiCard compact icon={BookOpen} label="Opening" value={gaFormatINR(statement.opening_paise, { drcr: true })} sub={`before ${gaDateText(from)}`} />
            <KpiCard compact icon={ArrowDownLeft} label="Debits" value={gaFormatINR(statement.total_debit_paise)} sub="in the period" />
            <KpiCard compact icon={ArrowUpRight} label="Credits" value={gaFormatINR(statement.total_credit_paise)} sub="in the period" />
            <KpiCard compact icon={Scale} label="Closing" value={gaFormatINR(statement.closing_paise, { drcr: true })} sub={`as at ${gaDateText(to)}`} />
          </KpiRow>
        </>
      )}

      <DataTable rows={rows} columns={columns} getRowId={r => r._i} onRowClick={r => onVoucher(r.voucher_id)}
        empty={gaReportEmpty({ known: Boolean(statement), failed, none: 'No entries in this period.', blocked })} />

      {changing && (
        <LedgerList mode="dialog" book={book} can={can} on={date} from={from} to={to} onClose={() => setChanging(false)}
          onOpen={ledger => { setChanging(false); if (ledger.id !== ledgerId) onPickLedger(ledger.id); }} />
      )}
    </div>
  );
}
