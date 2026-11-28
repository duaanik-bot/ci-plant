// Overview: the books at a glance, what needs someone first (design 2026-11-20 §8.6; MASTER §3, §4 rows A, B52, C7, §8). Props:
// { me, book, can, setBook, reloadMe }, as every page of the shell is given.
//
// GET /general-accounting/overview?book&on. Calm: at the top, what waits (approvals, my drafts and those sent back, bank lines to match,
// compliance due in 30 days, integration exceptions), each a quiet count; under it a few large figures (cash and bank, receivables and
// payables with what is overdue, the profit of the month and of the year to date, GST and TDS in the books, budget against actual by
// department). Every tile opens a drawer with what makes its figure, and from there its report, ledger or workspace.
//
// The tiles are the login's own (PUT /general-accounting/overview/tiles): Alt+A adds one, Alt+D takes off the one with the focus,
// Ctrl+Up / Ctrl+Down move it. F2 changes the day the Overview is as on. Ctrl+P prints it on the book's letterhead (recorded as an export);
// it can be shared as a WhatsApp or mail message the person sends from their own device (General Accounting sends nothing itself).
// A grant limited to some departments (design §7) sees the figures of its own lines, and is told which tiles are the whole book's.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronRight, Mail, MessageCircle, Plus, Printer, Settings2, X } from 'lucide-react';
import { api } from '../../api.js';
import { Button, PageHeader } from '../../components/ui.jsx';
import Modal from '../../components/general-accounting/shell/GaDialog.jsx';
import useReport from '../../components/general-accounting/useReport.js';
import Letterhead from '../../components/general-accounting/reports/Letterhead.jsx';
import { PeriodDialog, Skeleton, gaScreenFree, gaShownKeys } from '../../components/general-accounting/reports/reportKit.jsx';
import Drawer from '../../components/general-accounting/shell/Drawer.jsx';
import KeyBar from '../../components/general-accounting/shell/KeyBar.jsx';
import { LoadNotice } from '../../components/general-accounting/ReportParts.jsx';
import { useGaHotkeys } from '../../lib/general-accounting/hotkeys.js';
import { useGaPeriod } from '../../lib/general-accounting/period.js';
import { gaFormatINR } from '../../lib/general-accounting/money.js';
import { gaDateText } from '../../lib/general-accounting/voucher.js';
import { gaLedgerPath, gaPeriodStart } from '../../lib/general-accounting/reports.js';
import {
  gaMailLink, gaOverviewShareText, gaTileAdd, gaTileFace, gaTileLayout, gaTileMove, gaTileOf, gaTileRemove, gaTilesMissing, gaWhatsAppLink,
} from '../../lib/general-accounting/reports-ext.js';

const TONE = {
  ok: 'text-emerald-700', good: 'text-[#1D1D1F]', warn: 'text-amber-700', bad: 'text-red-700', neutral: 'text-[#1D1D1F]', muted: 'text-[#86868B]',
};
const GA = path => `/general-accounting/${path}`;

export default function Overview({ book }) {
  const navigate = useNavigate();
  const period = useGaPeriod();
  const [asked, setAsked] = useState(null);
  const day = asked ?? period.date;
  const [version, setVersion] = useState(0);
  const { data, failed, reload } = useReport(`/general-accounting/overview?${new URLSearchParams({ book: String(book.id), on: day })}`, version);
  const [tiles, setTiles] = useState(null);
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [dateOpen, setDateOpen] = useState(false);
  const [open, setOpen] = useState(null);
  const [focus, setFocus] = useState(null);
  const grid = useRef(null);
  useEffect(() => { if (data && tiles == null) setTiles(gaTileLayout(data.layout)); }, [data, tiles]);
  const layout = tiles ?? gaTileLayout(data?.layout);
  const attention = layout.filter(k => gaTileOf(k)?.kind === 'attention');
  const figures = layout.filter(k => gaTileOf(k)?.kind === 'figure');
  const money = p => gaFormatINR(p);

  const keep = async next => {
    setTiles(next);
    try { await api.put('/general-accounting/overview/tiles', { book_id: book.id, tiles: next }); } catch { /* api.js has said why */ }
  };
  const moveFocused = step => { if (focus) keep(gaTileMove(layout, focus, step)); };
  const removeFocused = () => { if (focus) { keep(gaTileRemove(layout, focus)); setFocus(null); } };
  const print = async () => {
    if (book.can_export !== true) { window.print(); return; }
    try { await api.post('/general-accounting/exports/audit', { book_id: book.id, report: 'overview', format: 'print', params: { on: day } }); } catch { return; }
    window.print();
  };
  const share = useMemo(() => (data ? gaOverviewShareText(book.name, data, layout, { money }) : ''), [data, layout, book.name]); // eslint-disable-line react-hooks/exhaustive-deps

  const keys = [
    { key: 'F2', label: 'Date', run: () => setDateOpen(true) },
    { key: 'Enter', label: 'Open the tile', run: () => focus && setOpen(focus), when: () => Boolean(focus) },
    { key: 'Alt+A', label: 'Add a tile', run: () => setAdding(true), when: () => gaTilesMissing(layout).length > 0 },
    { key: 'Alt+D', label: 'Remove the tile', run: removeFocused, when: () => Boolean(focus) },
    { key: 'Ctrl+Up', label: 'Move up', run: () => moveFocused(-1), when: () => Boolean(focus) },
    { key: 'Ctrl+Down', label: 'Move down', run: () => moveFocused(1), when: () => Boolean(focus) },
    { key: 'Ctrl+P', label: 'Print', run: print },
  ];
  useGaHotkeys(keys.filter(k => k.key !== 'Enter').map(k => ({ ...k, when: () => gaScreenFree() && (typeof k.when !== 'function' || k.when()) })), { scope: 'Overview' });

  const tileKey = (e, key) => {
    const list = [...(grid.current?.querySelectorAll('[data-tile]') ?? [])];
    const at = list.indexOf(e.currentTarget);
    const go = n => { const t = list[n]; if (t) { e.preventDefault(); t.focus(); } };
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') go(at + 1);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') go(at - 1);
    else if (e.key === 'Enter') { e.preventDefault(); setOpen(key); }
  };
  const tileProps = key => ({
    'data-tile': key, tabIndex: 0, onKeyDown: e => tileKey(e, key), onFocus: () => setFocus(key), onClick: () => setOpen(key),
    role: 'button', 'aria-label': gaTileOf(key)?.label,
  });

  return (
    <div>
      <Letterhead book={book} title="Overview" subtitle={`As on ${gaDateText(day)}`} />
      <div className="no-print">
        <PageHeader title="Overview" subtitle={`${book.name} · as on ${gaDateText(day)}`}
          actions={<div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" variant="secondary" onClick={() => setDateOpen(true)} title="F2">As on {gaDateText(day)}</Button>
            <Button size="sm" variant="secondary" onClick={() => setEditing(e => !e)}><Settings2 size={14} /> {editing ? 'Done' : 'Tiles'}</Button>
            <Button size="sm" variant="secondary" onClick={print} title="Ctrl+P"><Printer size={14} /> Print</Button>
            {data && <a className="inline-flex" href={gaWhatsAppLink(share)} target="_blank" rel="noreferrer"><Button size="sm" variant="secondary"><MessageCircle size={14} /> WhatsApp</Button></a>}
            {data && <a className="inline-flex" href={gaMailLink(`${book.name} — Overview as on ${day}`, share)}><Button size="sm" variant="secondary"><Mail size={14} /> Mail</Button></a>}
          </div>} />
      </div>

      <LoadNotice failed={failed} shown={Boolean(data)} what="the Overview" onRetry={reload} />
      {!data && !failed && <Skeleton rows={6} />}
      {data && (
        <>
          {data.before_books && (
            <div className="no-print mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-[#0A84FF]/20 bg-[#E1EFFF]/60 px-3 py-2 text-sm text-[#0064D2]">
              The books begin on {gaDateText(data.books_begin)}: nothing is posted on or before {gaDateText(day)}.
              {data.latest_posting && <Button size="sm" variant="secondary" onClick={() => setAsked(data.latest_posting)}>Show as on {gaDateText(data.latest_posting)}</Button>}
            </div>
          )}
          {data.scoped && <p className="mb-3 text-xs text-[#6E6E73]">Your access is limited to some departments: the figures are those of your departments' lines.</p>}

          <div ref={grid}>
            {attention.length > 0 && (
              <section aria-label="Needs attention" className="mb-4 grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-5">
                {attention.map(key => {
                  const face = gaTileFace(key, data.tiles, { money });
                  return (
                    <div key={key} {...tileProps(key)}
                      className={`relative cursor-pointer rounded-2xl border border-[#1D1D1F]/[0.06] bg-white/60 px-3 py-2.5 outline-none transition hover:bg-white focus:ring-2 focus:ring-[#0A84FF]/40 ${focus === key ? 'bg-white' : ''}`}>
                      {editing && <TileRemove onRemove={() => keep(gaTileRemove(layout, key))} />}
                      <div className="text-[11px] font-semibold text-[#6E6E73]">{gaTileOf(key).label}</div>
                      <div className={`text-2xl font-extrabold tabular-nums tracking-[-0.03em] ${TONE[face.tone] ?? ''}`}>{face.value}</div>
                      <div className="truncate text-[11px] text-[#86868B]" title={face.sub}>{face.sub}</div>
                    </div>
                  );
                })}
              </section>
            )}
            <section aria-label="The books" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4 print:grid-cols-3">
              {figures.map(key => {
                const face = gaTileFace(key, data.tiles, { money });
                return (
                  <div key={key} {...tileProps(key)}
                    className={`glass relative cursor-pointer rounded-[22px] p-5 outline-none transition hover:-translate-y-0.5 hover:shadow-lift focus:ring-2 focus:ring-[#0A84FF]/40 ${focus === key ? 'shadow-lift' : ''}`}>
                    {editing && <TileRemove onRemove={() => keep(gaTileRemove(layout, key))} />}
                    <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#86868B]">
                      {gaTileOf(key).label}<ChevronRight size={14} className="text-[#C7C7CC] print:hidden" />
                    </div>
                    <div className={`mt-2 text-3xl font-extrabold tabular-nums tracking-[-0.03em] ${TONE[face.tone] ?? ''}`}>{face.value}</div>
                    <div className="mt-1 text-xs text-[#6E6E73]">{face.sub}</div>
                  </div>
                );
              })}
              {editing && gaTilesMissing(layout).length > 0 && (
                <button type="button" onClick={() => setAdding(true)} className="no-print flex min-h-[7rem] items-center justify-center gap-2 rounded-[22px] border-2 border-dashed border-[#1D1D1F]/[0.10] text-sm font-semibold text-[#6E6E73] hover:bg-white/50">
                  <Plus size={16} /> Add a tile (Alt+A)
                </button>
              )}
            </section>
          </div>
        </>
      )}
      <KeyBar bindings={gaShownKeys(keys)} />

      <TileDrawer open={open} data={data} book={book} day={day} onClose={() => setOpen(null)} go={path => { setOpen(null); navigate(path); }} />
      <PeriodDialog open={dateOpen} to={day} asAt onAccept={p => { setAsked(p.to); setVersion(n => n + 1); }} onClose={() => setDateOpen(false)} />
      <Modal open={adding} onClose={() => setAdding(false)} title="Add a tile · Alt+A">
        <ul className="space-y-1">
          {gaTilesMissing(layout).map(k => (
            <li key={k}>
              <button type="button" onClick={() => { keep(gaTileAdd(layout, k)); setAdding(false); }} className="flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-sm font-medium hover:bg-[#0A84FF]/[0.07]">
                {gaTileOf(k).label}<Plus size={14} className="text-[#86868B]" />
              </button>
            </li>
          ))}
        </ul>
      </Modal>
    </div>
  );
}

function TileRemove({ onRemove }) {
  return (
    <button type="button" aria-label="Remove the tile" onClick={e => { e.stopPropagation(); onRemove(); }}
      className="no-print absolute right-2 top-2 rounded-full bg-white/90 p-1 text-[#86868B] shadow hover:text-red-600"><X size={12} /></button>
  );
}

// What makes a tile's figure, and where it opens.
function TileDrawer({ open, data, book, day, onClose, go }) {
  if (!open || !data) return null;
  const t = data.tiles[open];
  const tile = gaTileOf(open);
  const yearFrom = gaPeriodStart(day, book.books_begin);
  const link = (label, path) => <Button size="sm" onClick={() => go(path)}>{label} <ChevronRight size={14} /></Button>;
  const row = (label, value, onClick) => (
    <li key={label} className="flex items-center justify-between gap-3 py-2 text-sm">
      {onClick ? <button type="button" className="text-left font-medium hover:text-brand-600 hover:underline" onClick={onClick}>{label}</button> : <span>{label}</span>}
      <span className="whitespace-nowrap font-semibold tabular-nums">{value}</span>
    </li>
  );
  let body = null;
  let footer = null;
  if (t?.available === false) body = <p className="text-sm text-[#6E6E73]">{t.reason}</p>;
  else if (open === 'cash_bank') {
    body = <ul className="divide-y divide-[#1D1D1F]/[0.06]">{t.accounts.map(a => row(`${a.name}${a.account_last4 ? ` ••${a.account_last4}` : ''}${a.holder ? ` · ${a.holder}` : ''}`,
      gaFormatINR(a.balance_paise, { drcr: true }), () => go(`${gaLedgerPath(a.ledger_id, yearFrom, day)}`)))}</ul>;
    footer = link('Banking', GA('banking'));
  } else if (open === 'receivables' || open === 'payables') {
    body = (
      <ul className="divide-y divide-[#1D1D1F]/[0.06]">
        {row(t.bill_wise ? 'Open bills' : 'No bills recorded yet', t.bill_wise ? `${gaFormatINR(t.total_paise)} · ${t.bills}` : '—')}
        {t.bill_wise && row('Overdue', `${gaFormatINR(t.overdue_paise)} · ${t.overdue_count}`)}
        {t.oldest_due && row('Oldest due', gaDateText(t.oldest_due))}
        {row('In the party ledgers', gaFormatINR(t.ledger_balance_paise))}
        {t.bill_wise && row('On account (not against a bill)', gaFormatINR(t.on_account_paise))}
      </ul>
    );
    footer = link(open === 'receivables' ? 'Receivables' : 'Payables', GA(open));
  } else if (open === 'profit_month' || open === 'profit_ytd') {
    body = (
      <ul className="divide-y divide-[#1D1D1F]/[0.06]">
        {row('Gross profit', gaFormatINR(t.gross_paise))}
        {row('Net profit', gaFormatINR(t.net_paise))}
        {t.carried_in_paise != null && row('Carried in with the opening balances', gaFormatINR(t.carried_in_paise))}
        {t.with_carried_paise != null && row('Year to date with it', gaFormatINR(t.with_carried_paise))}
      </ul>
    );
    footer = link('Profit & Loss', `${GA('reports/profit-loss')}?${new URLSearchParams({ from: t.from, to: t.to })}`);
  } else if (open === 'approvals') {
    body = <p className="text-sm">{t.count} entr{t.count === 1 ? 'y waits' : 'ies wait'} for an Approver{t.oldest_submitted_at ? `, the oldest since ${gaDateText(String(t.oldest_submitted_at).slice(0, 10))}` : ''}.</p>;
    footer = link('Approvals', GA('vouchers?tab=approvals'));
  } else if (open === 'drafts') {
    body = <ul className="divide-y divide-[#1D1D1F]/[0.06]">{row('Drafts of yours', t.count)}{row('Sent back to you', t.sent_back)}{row('Yours waiting for approval', t.waiting)}</ul>;
    footer = link('My drafts', GA('vouchers?tab=drafts'));
  } else if (open === 'unreconciled') {
    body = <ul className="divide-y divide-[#1D1D1F]/[0.06]">{row('Lines to match', t.count)}{row('Money out', gaFormatINR(t.debit_paise))}{row('Money in', gaFormatINR(t.credit_paise))}{t.oldest_date && row('Oldest', gaDateText(t.oldest_date))}</ul>;
    footer = link('Banking', GA('banking'));
  } else if (open === 'compliance') {
    body = t.items.length ? <ul className="divide-y divide-[#1D1D1F]/[0.06]">{t.items.map(i => row(`${i.kind} · ${i.title}`, i.overdue ? `overdue since ${gaDateText(i.due_on)}` : `due ${gaDateText(i.due_on)}`))}</ul>
      : <p className="text-sm text-[#6E6E73]">Nothing falls due in the next 30 days.</p>;
    footer = link('Compliance', GA('compliance'));
  } else if (open === 'integration') {
    body = t.items.length ? <ul className="divide-y divide-[#1D1D1F]/[0.06]">{t.items.map(i => row(`${i.source_type} ${i.source_id}`, i.status))}</ul> : <p className="text-sm text-[#6E6E73]">No exceptions.</p>;
    footer = link('Integrations', GA('integrations'));
  } else if (open === 'gst' || open === 'tds') {
    body = open === 'gst'
      ? <ul className="divide-y divide-[#1D1D1F]/[0.06]">{row('Output tax', gaFormatINR(t.output_paise))}{row('Input credit', gaFormatINR(t.input_paise))}{row('Payable in the books', gaFormatINR(t.payable_paise))}{t.next_due && row(`Next: ${t.next_due.kind}`, gaDateText(t.next_due.due_on))}</ul>
      : <ul className="divide-y divide-[#1D1D1F]/[0.06]">{row('TDS payable', gaFormatINR(t.payable_paise))}{row('TDS receivable', gaFormatINR(t.receivable_paise))}{row('TCS payable', gaFormatINR(t.tcs_payable_paise))}{t.next_due && row(`Next: ${t.next_due.kind}`, gaDateText(t.next_due.due_on))}</ul>;
    footer = link('Compliance', GA('compliance'));
  } else if (open === 'departments') {
    body = !t.rows ? <p className="text-sm text-[#6E6E73]">{t.reason}</p> : (
      <table className="w-full text-sm tabular-nums">
        <thead><tr className="text-left text-[11px] uppercase tracking-[0.06em] text-[#86868B]"><th className="py-1">{t.dimension.name}</th><th className="py-1 text-right">Budget</th><th className="py-1 text-right">Actual</th><th className="py-1 text-right">Used</th></tr></thead>
        <tbody>
          {t.rows.map(r => (
            <tr key={r.value_id} className="border-t border-[#1D1D1F]/[0.06]">
              <td className="py-1.5">{r.name}</td><td className="py-1.5 text-right">{gaFormatINR(r.expense.budget_paise)}</td>
              <td className={`py-1.5 text-right ${r.expense.budget_paise && r.expense.actual_paise > r.expense.budget_paise ? 'text-red-700' : ''}`}>{gaFormatINR(r.expense.actual_paise)}</td>
              <td className="py-1.5 text-right">{r.expense.used_pct == null ? '—' : `${r.expense.used_pct}%`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    );
    footer = link('Budgets', GA('planning'));
  }
  return (
    <Drawer open title={tile?.label ?? ''} subtitle={`As on ${gaDateText(day)}`} onClose={onClose} footer={footer}>
      {body}
    </Drawer>
  );
}
