// Gateway: General Accounting's home, /general-accounting (S9, master design §3, §8.2; redesigned as cards and charts on
// 2026-11-20, docs/superpowers/specs/2026-11-20-ga-gateway-cards-charts-design.md; the Gateway block first and in Tally's columns on
// 2026-11-21, docs/superpowers/specs/2026-11-21-ga-gateway-ledgers-hsn-incometax-design.md §A) — Tally's Gateway, its words, letters
// and keys unchanged, drawn as a dashboard a person presses. Props: { me, book, can, setBook }.
//
//   The panel        one block on top, "Gateway of <book>":
//     its head       the book (F3 switches it), the current period (Alt+F2) and the current date with its weekday (F2), each a chip
//                    that does what its key does, kept for the session by useGaPeriod, and the date of the last entry;
//     what needs you the Attention strip's chips (shell/AttentionStrip.jsx): approvals, sent-back drafts, overdue receivables,
//                    payables due, compliance due, bank lines to match, integration exceptions, tasks, documents, drafts;
//     the sections   GaMenu layout="gateway": Masters · Transactions · Utilities · Reports as four columns side by side (two by two,
//                    then one, on narrower screens), General Accounting as a row of tiles under them. Each item has its icon, its name
//                    with the letter lit, its live count or a short line, and its key. One item is lit: Up and Down walk Tally's
//                    single list (a column's foot goes on to the next column's head), Left and Right jump to the column beside, Enter
//                    opens it, and every item's lit letter opens it when typed. Create and Alter open the list of masters
//                    (MasterList); Ledger opens the list of ledgers (LedgerList); Vouchers, Display More Reports, Import and Export open
//                    their lists in a dialog. A login limited to some departments has no Ledger: the list is the whole book's, which
//                    the server refuses it (model.js `wholeBook`, final review 2026-11-21).
//   The charts       under the panel: sales and purchases by month, cash and bank at each month end, what is owed by age, profit by
//                    month (shell/GatewayCharts.jsx), as on the current date (F2) and from the start of the session period; each opens
//                    its screen for the same days. None for a login limited to some departments (the charts cover the whole book).
//   The keys         one slim bar at the foot with the Gateway's keys and verbs (shell/KeyBar.jsx), every one clickable; the shell
//                    binds them on every screen.
//
// The strip's figures come from GET /general-accounting/books/:bookId/attention?on=<current date>, asked again whenever another login
// changes one of the tables it reads (useRealtimeRefresh). Until the first answer the strip says it is looking, and a failure says so
// with a Retry; a later failed refresh keeps the last figures and says so. Nothing is invented: a figure the server did not give is not
// drawn.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { LayoutGrid } from 'lucide-react';
import { api } from '../../api.js';
import AttentionStrip from '../../components/general-accounting/shell/AttentionStrip.jsx';
import GaMenu, { Kbd } from '../../components/general-accounting/shell/GaMenu.jsx';
import GatewayCharts from '../../components/general-accounting/shell/GatewayCharts.jsx';
import KeyBar from '../../components/general-accounting/shell/KeyBar.jsx';
import { useGaShell } from '../../components/general-accounting/shell/context.js';
import { GA_MENUS, gaLongDate, gaShortDate } from '../../components/general-accounting/shell/model.js';
import useRealtimeRefresh from '../../lib/useRealtimeRefresh.js';
import { gaOverlayOpen } from '../../lib/general-accounting/hotkeys.js';
import { gaKeyLabel } from '../../lib/general-accounting/keymatch.js';
import { gaFyOf, useGaPeriod, gaToday } from '../../lib/general-accounting/period.js';
import { gaRoleLabel } from '../../lib/general-accounting/setup.js';
import { gaTypeLabel } from '../../lib/general-accounting/voucher.js';

// The tables the strip is counted from: a change to any of them asks again.
export const GA_ATTENTION_TABLES = Object.freeze(['ga_vouchers', 'ga_bills', 'ga_allocations', 'ga_compliance_items', 'ga_bank_lines',
  'ga_source_links', 'ga_tasks', 'ga_documents', 'ga_access']);

function useAttention(bookId, on) {
  const [answer, setAnswer] = useState(null);
  const [failed, setFailed] = useState(false);
  const asked = useRef(0);
  const load = useCallback(() => {
    const ask = ++asked.current;
    return api.get(`/general-accounting/books/${bookId}/attention?on=${encodeURIComponent(on)}`)
      .then(a => { if (ask === asked.current) { setAnswer(a); setFailed(false); } })
      .catch(() => { if (ask === asked.current) setFailed(true); });
  }, [bookId, on]);
  useEffect(() => { load(); }, [load]);
  useRealtimeRefresh(load, GA_ATTENTION_TABLES);
  return { answer: answer && answer.book_id === bookId ? answer : null, failed, reload: load };
}

export default function Gateway({ me, book, can }) {
  const shell = useGaShell();
  const location = useLocation();
  const { date, from, to } = useGaPeriod();
  const { answer, failed, reload } = useAttention(book.id, date);
  const strip = useRef(null);

  // Ctrl+Alt+S, or a link here asking for it: the keyboard goes to the strip.
  useEffect(() => {
    if (location.state?.gaFocus === 'attention') setTimeout(() => strip.current?.focus(), 0);
  }, [location.state]);

  const today = gaToday();
  const countOf = item => {
    if (!item.count || !answer) return null;
    const v = answer[item.count];
    const n = typeof v === 'number' ? v : v?.count;
    if (!n) return null;
    if (item.count === 'daybook_on') return date === today ? `${n} today` : `${n} on ${gaShortDate(date)}`;
    if (item.count === 'approvals') return `${n} waiting`;
    if (item.count === 'tasks') return v.overdue ? `${n} open · ${v.overdue} late` : `${n} open`;
    if (item.count === 'inbox') return `${n} to review`;
    if (item.count === 'compliance_due') return v.overdue ? `${n} due · ${v.overdue} late` : `${n} due`;
    if (item.count === 'bank_unmatched') return `${n} to match`;
    if (item.count === 'integration_exceptions') return `${n} to look at`;
    return String(n);
  };

  // The Gateway's keys: the shell binds them on every screen; here they are shown, and clickable. F2, Alt+F2 and F3 are the header's
  // chips, What needs me is the strip itself and Features is on F1's sheet; the bar at the foot draws the rest (`bar: true`), in one row.
  const several = me.books.length > 1;
  const keys = [
    { key: 'F2', label: 'Date', hint: gaShortDate(date), run: () => shell.run('date') },
    { key: 'Alt+F2', label: 'Period', hint: `${gaShortDate(from)} to ${gaShortDate(to)}`, run: () => shell.run('period') },
    { key: 'F3', label: 'Book', hint: several ? 'switch' : book.code, run: () => shell.run('switchBook'), when: () => several },
    { key: 'F10', label: 'Vouchers & masters', run: () => shell.run('vouchersList'), bar: true },
    { key: 'Shift+F11', label: 'Features', run: () => shell.open('setup/features') },
    { key: 'Ctrl+Alt+S', label: 'What needs me', run: () => strip.current?.focus() },
    { key: 'Alt+G', label: 'Go To', run: () => shell.run('goTo'), bar: true },
    { key: 'Alt+F', label: 'Find', run: () => shell.run('find'), bar: true },
    { key: 'Ctrl+Alt+A', label: 'Approvals', run: () => shell.open('vouchers?tab=approvals'), when: () => can('approve'), bar: true },
    { key: 'F1', label: 'Keys', run: () => shell.run('sheet'), bar: true },
  ];

  // The charts are as on the current date (F2), the day Receivables, Payables and Banking use, so a chart and the screen it opens show
  // the same figures; their months start with the session period, or with F2's own financial year when the period starts after F2
  // (review, 2026-11-21). The month charts open the Profit & Loss for the very days they draw.
  const chartFrom = from <= date ? from : gaFyOf(date).from;

  const last = answer?.last_entry;
  const chip = 'flex items-center gap-2 rounded-full border border-white/70 bg-white/75 px-3 py-1.5 text-xs font-semibold text-[#1D1D1F] shadow-[inset_0_1px_0_rgba(255,255,255,.9),0_1px_2px_rgba(29,29,31,.05)] transition-colors enabled:hover:bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0064D2]/40';
  return (
    <div>
      <section aria-label={`Gateway of ${book.name}`} className="ci-form-panel mb-4">
        {/* The title's block is as wide as its words (flex-auto, not flex-1): when the line runs out the chips wrap beneath it,
            so the title is never cut to make room for them (review, 2026-11-21); on a wide screen they sit beside it. */}
        <header className="flex flex-wrap items-center gap-x-4 gap-y-3" aria-label="Book, period and date">
          <div className="flex min-w-0 max-w-full flex-auto items-center gap-3">
            <span aria-hidden className="grid h-11 w-11 shrink-0 place-items-center rounded-2xl bg-gradient-to-b from-[#0A84FF] to-[#0064D2] text-white shadow-[0_8px_18px_-8px_rgba(0,100,210,0.65),inset_0_1px_0_rgba(255,255,255,0.35)]">
              <LayoutGrid size={20} strokeWidth={2.2} />
            </span>
            <div className="min-w-0">
              <h1 className="break-words text-xl font-extrabold leading-tight tracking-[-0.02em] text-[#1D1D1F]">Gateway of {book.name}</h1>
              <p className="truncate text-[11px] text-[#86868B]">
                Last entry {answer ? (last ? `${gaShortDate(last.voucher_date)} · ${last.number} (${gaTypeLabel(last.voucher_type)})` : '— nothing posted yet') : '…'}
                {' · '}{(book.roles ?? []).map(gaRoleLabel).join(' · ')}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => shell.run('switchBook')} disabled={!several} className={chip} title={several ? 'Switch book (F3)' : book.name}>
              <span className="font-mono">{book.code}</span>{several && <><span className="font-normal text-[#6E6E73]">Switch</span><Kbd>{gaKeyLabel('F3')}</Kbd></>}
            </button>
            <button type="button" onClick={() => shell.run('period')} className={chip}>
              <span className="tabular-nums">{gaShortDate(from)} to {gaShortDate(to)}</span><Kbd>{gaKeyLabel('Alt+F2')}</Kbd>
            </button>
            <button type="button" onClick={() => shell.run('date')} className={chip}>
              <span className="tabular-nums">{gaLongDate(date)}</span><Kbd>{gaKeyLabel('F2')}</Kbd>
            </button>
            {date !== today && <span className="text-xs text-[#86868B]">(today is {gaShortDate(today)})</span>}
          </div>
        </header>

        <div className="mt-3 border-t border-[#1D1D1F]/[0.06] pt-3">
          <AttentionStrip answer={answer} failed={failed} onRetry={reload} onOpen={target => shell.open(target)} focusRef={strip} />
        </div>

        <div className="mt-4">
          <GaMenu menu={GA_MENUS.gateway} layout="gateway" can={can} canExport={book.can_export} scoped={Boolean(book.scoped)} onPick={item => shell.openItem(item)} scope="Gateway"
            guard={() => !gaOverlayOpen()} countOf={countOf} autoFocus />
        </div>
        <p className="mt-3 text-center text-[11px] text-[#86868B]">
          <Kbd>↑</Kbd> <Kbd>↓</Kbd> down the list, <Kbd>←</Kbd> <Kbd>→</Kbd> across the columns, <Kbd>Enter</Kbd> to open, or type the lit letter
        </p>
      </section>

      {!book.scoped && <GatewayCharts bookId={book.id} on={date} from={chartFrom} onOpen={target => shell.open(target)} />}

      <KeyBar bindings={keys} />
    </div>
  );
}
