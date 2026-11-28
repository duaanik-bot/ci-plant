// SalesOrderList: the Sales orders page's list (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.6; plan
// docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 20). Props:
//
//   <SalesOrderList book={book} can={can} onOpen={id => …} onNew={() => …} />
//
// GET /general-accounting/sales-orders?book&party: the book's orders, newest first, each with its shown status, its lines and what is ordered
// and pending on them. The chips filter by the shown status — Open (something left to bill: the list opens on it) · Billed · Closed (closed
// short) · Cancelled, or all — each with its count; a party chosen asks the server for that party's orders alone. ↑/↓ move from row to row
// and Enter opens one; Alt+C makes a new order. The list reads itself again when another login changes an order or posts an invoice.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, PageHeader, SearchInput, Select, rowMatches } from '../../ui.jsx';
import useRealtimeRefresh from '../../../lib/useRealtimeRefresh.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaDateText } from '../../../lib/general-accounting/voucher.js';
import KeyBar from '../shell/KeyBar.jsx';
import { ToneChip } from '../arap/ArapParts.jsx';

const STATUSES = [['open', 'Open'], ['billed', 'Billed'], ['closed', 'Closed'], ['cancelled', 'Cancelled']];
const TONE = Object.freeze({ open: 'info', billed: 'good', closed: 'warn', cancelled: 'neutral' });
const LABEL = Object.freeze(Object.fromEntries(STATUSES));
const TABLES = ['ga_sales_orders', 'ga_sales_order_lines', 'ga_vouchers', 'ga_arap_lines'];

export default function SalesOrderList({ book, can, onOpen, onNew }) {
  const [party, setParty] = useState('');            // a ledger id as text; '' every party
  const [status, setStatus] = useState('open');      // a shown status; '' all
  const [search, setSearch] = useState('');
  const [answer, setAnswer] = useState({ key: null, orders: null, failed: false });
  const [parties, setParties] = useState(() => new Map());   // every party seen in this book's lists: the filter's choices
  const asked = `${book.id}|${party}`;
  const seq = useRef(0);
  const load = useCallback(() => {
    const mine = ++seq.current;
    const query = new URLSearchParams({ book: String(book.id), ...(party ? { party } : {}) });
    return api.get(`/general-accounting/sales-orders?${query}`)
      .then(a => {
        if (mine !== seq.current) return;
        const orders = a.orders ?? [];
        setAnswer({ key: asked, orders, failed: false });
        setParties(m => {
          const next = new Map(m);
          for (const o of orders) next.set(String(o.party_ledger_id), o.party_name);
          return next;
        });
      })
      .catch(() => { if (mine === seq.current) setAnswer(s => ({ ...s, key: asked, failed: true })); });
  }, [asked]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);
  useRealtimeRefresh(load, TABLES);

  const known = answer.key === asked && answer.orders != null;
  const all = known ? answer.orders : [];
  const counts = useMemo(() => {
    const c = Object.fromEntries(STATUSES.map(([k]) => [k, 0]));
    for (const o of all) c[o.shown_status] = (c[o.shown_status] ?? 0) + 1;
    return c;
  }, [all]);
  const rows = useMemo(() => all.filter(o => (!status || o.shown_status === status) && (!search.trim() || rowMatches(o, search))), [all, status, search]);
  const partyOptions = useMemo(() => [{ value: '', label: 'Every party' },
    ...[...parties].sort((a, b) => String(a[1]).localeCompare(String(b[1]))).map(([id, name]) => ({ value: id, label: name }))], [parties]);

  const canEnter = can('enter');
  const keys = [
    { key: 'Alt+C', label: 'New order', run: () => onNew(), inInputs: true, bar: true, primary: true, when: () => canEnter },
  ];
  useGaHotkeys(keys, { scope: 'Sales orders' });

  // Enter opens the row; ↑/↓ move the keyboard to the row above or below.
  const open = (e, o) => {
    if (e.key === 'Enter') { e.preventDefault(); onOpen(o.id); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const to = e.key === 'ArrowDown' ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling;
      to?.focus();
    }
  };
  const chip = (value, label, count) => (
    <button key={value || 'all'} type="button" onClick={() => setStatus(value)} aria-pressed={status === value}
      className={`rounded-full px-3 py-1 text-xs font-semibold transition ${status === value ? 'bg-[#0A84FF] text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
      {label}{count == null ? '' : <span className="ml-1 opacity-70">{count}</span>}
    </button>
  );

  return (
    <div>
      <PageHeader title="Sales orders" subtitle="The customers' orders this book bills: what each one ordered, what is billed, and what is left."
        actions={canEnter ? <Button onClick={onNew}><Plus className="h-4 w-4" />New order (Alt+C)</Button> : null} />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {STATUSES.map(([value, label]) => chip(value, label, known ? counts[value] : null))}
        {chip('', 'All', known ? all.length : null)}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <div className="w-60"><Select aria-label="Party" options={partyOptions} value={party} onChange={e => setParty(e.target.value)} /></div>
          <SearchInput value={search} onChange={setSearch} placeholder="Find an order, party, reference…" className="w-64" />
        </div>
      </div>
      <div className="ci-data-panel overflow-x-auto">
        <table className="w-full border-collapse text-sm tabular-nums">
          <thead>
            <tr className="border-b border-[#1D1D1F]/[0.08] text-left text-[11px] uppercase tracking-[0.06em] text-[#86868B]">
              <th className="px-3 py-2">Date</th><th className="px-3 py-2">Order no.</th><th className="px-3 py-2">Party</th><th className="px-3 py-2">Our ref.</th>
              <th className="px-3 py-2">Due</th><th className="px-3 py-2 text-right">Lines</th><th className="px-3 py-2 text-right">Ordered</th>
              <th className="px-3 py-2 text-right">Pending</th><th className="px-3 py-2">Status</th>
            </tr>
          </thead>
          <tbody>
            {!known && <tr><td colSpan={9} className="px-3 py-10 text-center text-[#86868B]">
              {answer.failed ? <>The orders could not be read. <button type="button" className="font-semibold text-brand-600 hover:underline" onClick={load}>Retry</button></> : 'Reading the orders…'}
            </td></tr>}
            {known && rows.length === 0 && <tr><td colSpan={9} className="px-3 py-10 text-center text-[#86868B]">
              {all.length === 0 ? (canEnter ? 'No sales order yet: Alt+C makes the first one.' : 'No sales order yet.') : 'No order matches these filters.'}
            </td></tr>}
            {rows.map(o => (
              <tr key={o.id} tabIndex={0} onKeyDown={e => open(e, o)} onClick={() => onOpen(o.id)}
                className="cursor-pointer border-t border-[#1D1D1F]/[0.04] outline-none hover:bg-[#0A84FF]/[0.04] focus:bg-[#0A84FF]/[0.06]">
                <td className="whitespace-nowrap px-3 py-1.5">{gaDateText(o.order_date)}</td>
                <td className="whitespace-nowrap px-3 py-1.5 font-semibold text-brand-600">{o.order_no}</td>
                <td className="px-3 py-1.5">{o.party_name}</td>
                <td className="px-3 py-1.5 text-[#6E6E73]">{o.our_ref ?? ''}</td>
                <td className="whitespace-nowrap px-3 py-1.5">{o.due_date ? gaDateText(o.due_date) : ''}</td>
                <td className="px-3 py-1.5 text-right">{o.lines}</td>
                <td className="whitespace-nowrap px-3 py-1.5 text-right">{gaFormatINR(o.ordered_value_paise)}</td>
                <td className="whitespace-nowrap px-3 py-1.5 text-right">{o.pending_value_paise ? gaFormatINR(o.pending_value_paise) : '—'}</td>
                <td className="px-3 py-1.5"><ToneChip tone={TONE[o.shown_status] ?? 'neutral'}>{LABEL[o.shown_status] ?? o.shown_status}</ToneChip></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <KeyBar bindings={keys} />
    </div>
  );
}
