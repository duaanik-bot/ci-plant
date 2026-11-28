// GatewayCharts: the Gateway's charts (design 2026-11-20-ga-gateway-cards-charts) — sales and purchases by month, cash and bank at
// each month end, what customers and vendors owe by age, and profit by month — each a card that opens the screen it summarises.
// It draws GET /general-accounting/books/:bookId/gateway-charts (server/src/ga-gateway.js), whose figures are the reports' own.
//
//   <GatewayCharts bookId={book.id} on={day} from={periodStart} onOpen={to => shell.open(to)} />
//
// The marks keep the dataviz rules: bars at most 24px with a 4px rounded end and a 2px gap, a 2px line with a soft area, hairline
// grid, one axis, the reference palette (the sales and purchases pair and the ageing ramp were run through the colour-blind
// validator), a legend wherever two series share a chart, a tooltip on hover that lists every series of the month (values first),
// and every figure again in a table a screen reader reads. A login whose grant is limited to some departments is answered
// { available: false }: nothing is drawn. A refresh (another login posting: useRealtimeRefresh) keeps the last picture, dimmed, until
// the new one arrives; nothing is invented while it is away.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { api } from '../../../api.js';
import useRealtimeRefresh from '../../../lib/useRealtimeRefresh.js';
import { gaChartScale, gaCompactINR } from '../../../lib/general-accounting/gatewayCharts.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { Button } from '../../ui.jsx';
import { Kbd } from './GaMenu.jsx';
import { gaShortDate } from './model.js';

// The tables the charts are drawn from: a change to any of them draws them again.
export const GA_CHART_TABLES = Object.freeze(['ga_vouchers', 'ga_bills', 'ga_allocations']);

const SALES = '#2a78d6';
const PURCHASES = '#eb6834';
const PROFIT = '#2a78d6';
const LOSS = '#e34948';
const CASH = '#2a78d6';
const AGE_COLOURS = ['#86b6ef', '#5598e7', '#2a78d6', '#1c5cab', '#104281'];
const AGE_TEXT = ['#0b0b0b', '#ffffff', '#ffffff', '#ffffff', '#ffffff'];
const GRID = '#e1e0d9';
const BASELINE = '#c3c2b7';
const MUTED = '#86868B';

const H = 172;                                        // the chart's height: the plot and the months under it
const PAD = { left: 48, right: 10, top: 12, bottom: 24 };

function useCharts(bookId, on, from) {
  const [answer, setAnswer] = useState(null);
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const asked = useRef(0);
  const load = useCallback(() => {
    const ask = ++asked.current;
    setBusy(true);
    return api.get(`/general-accounting/books/${bookId}/gateway-charts?on=${encodeURIComponent(on)}&from=${encodeURIComponent(from)}`)
      .then(a => { if (ask === asked.current) { setAnswer(a); setFailed(false); } })
      .catch(() => { if (ask === asked.current) setFailed(true); })
      .finally(() => { if (ask === asked.current) setBusy(false); });
  }, [bookId, on, from]);
  useEffect(() => { load(); }, [load]);
  useRealtimeRefresh(load, GA_CHART_TABLES);
  return { answer: answer && answer.book_id === bookId ? answer : null, busy, failed, reload: load };
}

// The width a chart has, measured, so its text stays 11px whatever the card's width.
function useWidth(fallback = 360) {
  const ref = useRef(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const watch = new ResizeObserver(entries => {
      const w = Math.round(entries[0]?.contentRect?.width ?? 0);
      if (w > 0) setWidth(w);
    });
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  return [ref, width];
}

// Where things go in a chart `width` wide with `n` months on a value scale.
function frame(width, n, scale) {
  const x0 = PAD.left;
  const x1 = Math.max(x0 + 60, width - PAD.right);
  const y0 = PAD.top;
  const y1 = H - PAD.bottom;
  const band = (x1 - x0) / Math.max(1, n);
  const span = scale.hi - scale.lo || 1;
  return { x0, x1, y0, y1, band, cx: i => x0 + band * (i + 0.5), y: v => y1 - ((v - scale.lo) / span) * (y1 - y0) };
}

// A bar from the zero line to value v: its far end rounded (4px, or less on a thin or short bar), its end at the zero line square.
function barPath(x, w, v, f) {
  const zero = f.y(0);
  let end = f.y(v);
  if (v !== 0 && Math.abs(end - zero) < 1.5) end = zero + (v > 0 ? -1.5 : 1.5);   // a figure too small to see still shows
  const h = Math.abs(end - zero);
  if (h === 0) return null;
  const r = Math.max(0, Math.min(4, w / 2, h));
  if (end < zero) return `M${x},${zero}V${end + r}Q${x},${end} ${x + r},${end}H${x + w - r}Q${x + w},${end} ${x + w},${end + r}V${zero}Z`;
  return `M${x},${zero}V${end - r}Q${x},${end} ${x + r},${end}H${x + w - r}Q${x + w},${end} ${x + w},${end - r}V${zero}Z`;
}

function Axes({ f, scale, months }) {
  const every = f.band < 30 ? 2 : 1;
  return (
    <g aria-hidden>
      {scale.ticks.map(t => (
        <g key={t}>
          <line x1={f.x0} x2={f.x1} y1={f.y(t)} y2={f.y(t)} stroke={t === 0 ? BASELINE : GRID} strokeWidth="1" shapeRendering="crispEdges" />
          <text x={f.x0 - 6} y={f.y(t) + 3.5} textAnchor="end" fontSize="11" fill={MUTED} style={{ fontVariantNumeric: 'tabular-nums' }}>{gaCompactINR(t)}</text>
        </g>
      ))}
      {months.map((m, i) => ((i % every === 0 || i === months.length - 1)
        ? <text key={m.key} x={f.cx(i)} y={H - 7} textAnchor="middle" fontSize="11" fill={MUTED}>{m.label}</text> : null))}
    </g>
  );
}

// One band per month that the pointer can rest on: the tooltip follows the month, not a 2px mark.
function HoverBands({ f, n, onHover }) {
  return (
    <g>
      {Array.from({ length: n }, (_, i) => (
        <rect key={i} x={f.x0 + f.band * i} y={f.y0} width={f.band} height={f.y1 - f.y0} fill="transparent" onPointerEnter={() => onHover(i)} />
      ))}
    </g>
  );
}

function Tip({ f, i, width, title, rows }) {
  if (i == null) return null;
  const left = Math.min(Math.max(f.cx(i), 80), width - 80);
  return (
    <div className="pointer-events-none absolute top-0 z-10 -translate-x-1/2 rounded-xl border border-[#1D1D1F]/[0.08] bg-white/95 px-2.5 py-1.5 text-xs shadow-lift"
      style={{ left }}>
      <div className="text-[11px] font-semibold text-[#6E6E73]">{title}</div>
      {rows.map(r => (
        <div key={r.name} className="flex items-center gap-2 whitespace-nowrap">
          <span aria-hidden className="inline-block h-0.5 w-3 rounded-full" style={{ background: r.colour }} />
          <span className="font-semibold tabular-nums text-[#1D1D1F]">{gaFormatINR(r.value)}</span>
          <span className="text-[#86868B]">{r.name}</span>
        </div>
      ))}
    </div>
  );
}

function Nothing({ text = 'Nothing posted in these months yet.' }) {
  return <div className="pointer-events-none absolute inset-x-0 top-[40%] text-center text-xs text-[#86868B]">{text}</div>;
}

function Swatch({ colour, line = false }) {
  return <span aria-hidden className={`inline-block ${line ? 'h-0.5 w-3' : 'h-2.5 w-2.5'} rounded-[3px]`} style={{ background: colour }} />;
}

// A screen reader's copy of a chart: the figures as a table.
function FigureTable({ caption, head, rows }) {
  return (
    <table className="sr-only">
      <caption>{caption}</caption>
      <thead><tr>{head.map(h => <th key={h} scope="col">{h}</th>)}</tr></thead>
      <tbody>
        {rows.map(r => <tr key={r[0]}>{r.map((c, i) => (i === 0 ? <th key={i} scope="row">{c}</th> : <td key={i}>{c}</td>))}</tr>)}
      </tbody>
    </table>
  );
}

function ChartCard({ title, sub, figure = null, opens = null, openLabel, letter = null, onOpen, busy, table = null, children }) {
  return (
    <section aria-label={title} className={`ci-form-panel relative flex min-w-0 flex-col transition-opacity duration-300 ${busy ? 'opacity-60' : ''}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-bold tracking-[-0.01em] text-[#1D1D1F]">{title}</h3>
          {sub && <p className="text-xs text-[#86868B]">{sub}</p>}
        </div>
        {opens && (
          <button type="button" onClick={() => onOpen(opens)}
            className="flex shrink-0 items-center gap-1.5 rounded-full px-2 py-1 text-xs font-semibold text-[#0064D2] transition-colors hover:bg-[#0064D2]/[0.08] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0064D2]/40">
            {openLabel}{letter && <Kbd>{letter}</Kbd>}<ArrowUpRight size={14} aria-hidden />
          </button>
        )}
      </div>
      {figure}
      <div className={`relative mt-1 ${opens ? 'cursor-pointer' : ''}`} onClick={opens ? () => onOpen(opens) : undefined}>{children}</div>
      {table}
    </section>
  );
}

// The months a chart draws, with their years: 'Apr 2026 to Nov 2026'.
const monthName = m => `${m.label} ${m.key.slice(0, 4)}`;
const monthSpan = months => (months.length > 1 ? `${monthName(months[0])} to ${monthName(months[months.length - 1])}` : (months[0] ? monthName(months[0]) : ''));

// The Profit & Loss for the very days the month charts draw (its Sales Accounts, Purchase Accounts and profit lines are their
// figures), whatever the session period is: a period in the address wins over the session's (reports-ext.js gaWithPeriod).
const plOf = data => `reports/profit-loss?from=${data.from}&to=${data.on}`;

function SalesPurchases({ data, onOpen, busy }) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState(null);
  const { months, sales_paise: sales, purchases_paise: purchases } = data;
  const scale = gaChartScale(Math.min(0, ...sales, ...purchases), Math.max(0, ...sales, ...purchases));
  const f = frame(width, months.length, scale);
  const w = Math.max(3, Math.min(14, (f.band - 10) / 2));
  const empty = sales.every(v => v === 0) && purchases.every(v => v === 0);
  const span = monthSpan(months);
  return (
    <ChartCard title="Sales and purchases" sub={`Before GST, by month, ${span}`} opens={plOf(data)} openLabel="Profit & Loss" onOpen={onOpen} busy={busy}
      figure={(
        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-[#6E6E73]">
          <span className="flex items-center gap-1.5"><Swatch colour={SALES} />Sales <span className="font-semibold tabular-nums text-[#1D1D1F]">{gaFormatINR(data.totals.sales_paise)}</span></span>
          <span className="flex items-center gap-1.5"><Swatch colour={PURCHASES} />Purchases <span className="font-semibold tabular-nums text-[#1D1D1F]">{gaFormatINR(data.totals.purchases_paise)}</span></span>
        </div>
      )}
      table={<FigureTable caption="Sales and purchases by month" head={['Month', 'Sales', 'Purchases']}
        rows={months.map((m, i) => [m.label, gaFormatINR(sales[i]), gaFormatINR(purchases[i])])} />}>
      <div ref={ref} className="relative" onPointerLeave={() => setHover(null)}>
        <svg width={width} height={H} role="img" aria-label={`Sales and purchases by month, ${span}`}>
          <Axes f={f} scale={scale} months={months} />
          {months.map((m, i) => (
            <g key={m.key} opacity={hover == null || hover === i ? 1 : 0.55}>
              {barPath(f.cx(i) - w - 1, w, sales[i], f) && <path d={barPath(f.cx(i) - w - 1, w, sales[i], f)} fill={SALES} />}
              {barPath(f.cx(i) + 1, w, purchases[i], f) && <path d={barPath(f.cx(i) + 1, w, purchases[i], f)} fill={PURCHASES} />}
            </g>
          ))}
          <HoverBands f={f} n={months.length} onHover={setHover} />
        </svg>
        {empty && <Nothing />}
        <Tip f={f} i={hover} width={width} title={hover == null ? '' : months[hover].label}
          rows={hover == null ? [] : [{ name: 'Sales', colour: SALES, value: sales[hover] }, { name: 'Purchases', colour: PURCHASES, value: purchases[hover] }]} />
      </div>
    </ChartCard>
  );
}

function CashBank({ data, onOpen, busy }) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState(null);
  const { months, cash_bank_paise: cash } = data;
  const scale = gaChartScale(Math.min(0, ...cash), Math.max(0, ...cash));
  const f = frame(width, months.length, scale);
  const points = cash.map((v, i) => [f.cx(i), f.y(v)]);
  const line = points.map(([x, y], i) => `${i ? 'L' : 'M'}${x},${y}`).join('');
  const zero = f.y(0);
  const area = points.length ? `M${points[0][0]},${zero}${points.map(([x, y]) => `L${x},${y}`).join('')}L${points[points.length - 1][0]},${zero}Z` : '';
  const lastIndex = cash.length - 1;
  const [lx, ly] = points[lastIndex] ?? [0, 0];
  // The latest balance's label sits away from the line coming into it: below when the line falls to it, above when it rises, and
  // inside the plot either way.
  const prevY = points[lastIndex - 1]?.[1];
  const labelBelow = (prevY != null ? prevY < ly : false) ? ly + 16 <= f.y1 - 2 : ly - 10 < f.y0 + 8;
  const latest = cash[lastIndex] ?? 0;
  return (
    <ChartCard title="Cash and bank" sub="Balance at each month end" opens="banking" openLabel="Banking" letter="N" onOpen={onOpen} busy={busy}
      figure={<div className="mt-1 text-xs text-[#6E6E73]"><span className="text-base font-bold text-[#1D1D1F]">{gaFormatINR(latest)}</span> as on {gaShortDate(months[lastIndex]?.to)}</div>}
      table={<FigureTable caption="Cash and bank at each month end" head={['Month', 'Balance']} rows={months.map((m, i) => [m.label, gaFormatINR(cash[i])])} />}>
      <div ref={ref} className="relative" onPointerLeave={() => setHover(null)}>
        <svg width={width} height={H} role="img" aria-label="Cash and bank balance at each month end">
          <Axes f={f} scale={scale} months={months} />
          {area && <path d={area} fill={CASH} opacity="0.1" />}
          {line && <path d={line} fill="none" stroke={CASH} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />}
          {hover != null && <line x1={f.cx(hover)} x2={f.cx(hover)} y1={f.y0} y2={f.y1} stroke="#1D1D1F" strokeOpacity="0.2" strokeWidth="1" />}
          {hover != null && <circle cx={points[hover][0]} cy={points[hover][1]} r="4" fill={CASH} stroke="#fff" strokeWidth="2" />}
          {points.length > 0 && <circle cx={lx} cy={ly} r="4" fill={CASH} stroke="#fff" strokeWidth="2" />}
          {points.length > 0 && (
            <text x={lx - 8} y={labelBelow ? ly + 16 : ly - 9} textAnchor="end" fontSize="11" fontWeight="600" fill="#1D1D1F">{gaCompactINR(latest)}</text>
          )}
          <HoverBands f={f} n={months.length} onHover={setHover} />
        </svg>
        {cash.every(v => v === 0) && <Nothing text="No money in the bank or cash ledgers yet." />}
        <Tip f={f} i={hover} width={width} title={hover == null ? '' : `End of ${months[hover].label}`}
          rows={hover == null ? [] : [{ name: 'Cash and bank', colour: CASH, value: cash[hover] }]} />
      </div>
    </ChartCard>
  );
}

// One whole split by age: blocks as wide as their share, the share printed where it fits.
function AgeBar({ label, side, onOpen, opens, note }) {
  const parts = [side.not_due_paise, ...side.buckets];
  const names = ['Not due', ...side.labels.map(l => `${l} days`)];
  const total = side.open_paise;
  return (
    <button type="button" onClick={() => onOpen(opens)}
      aria-label={`${label} ${gaFormatINR(total)}: ${parts.map((v, i) => `${names[i]} ${gaFormatINR(v)}`).join(', ')}`}
      className="group block w-full rounded-xl p-1.5 text-left transition-colors hover:bg-[#1D1D1F]/[0.03] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0064D2]/40">
      <span className="flex items-baseline justify-between gap-2 text-xs text-[#6E6E73]">
        <span>{label}</span>
        <span className="font-semibold tabular-nums text-[#1D1D1F]">{gaFormatINR(total)}</span>
      </span>
      {total > 0 ? (
        <span className="mt-1 flex h-7 gap-0.5">
          {parts.map((v, i) => {
            if (v <= 0) return null;
            const share = v / total;
            return (
              <span key={names[i]} title={`${names[i]}: ${gaFormatINR(v)} (${Math.round(share * 100)}%)`}
                className="flex items-center overflow-hidden rounded px-1.5 text-[11px] font-semibold tabular-nums"
                style={{ flexGrow: v, flexBasis: 0, minWidth: 3, background: AGE_COLOURS[i], color: AGE_TEXT[i] }}>
                {share >= 0.09 ? `${Math.round(share * 100)}%` : ''}
              </span>
            );
          })}
        </span>
      ) : <span className="mt-1 block text-xs text-[#86868B]">Nothing owed.</span>}
      {note && <span className="mt-1 block text-[11px] text-[#86868B]">{note}</span>}
    </button>
  );
}

function Owed({ data, on, onOpen, busy }) {
  const { receivable, payable } = data.ageing;
  const names = ['Not due', ...receivable.labels.map(l => `${l} days`)];
  return (
    <ChartCard title="What is owed, by age" sub={`As on ${gaShortDate(on)}`} busy={busy}
      table={<FigureTable caption="Receivables and payables by age" head={['Age', 'Customers owe', 'You owe']}
        rows={names.map((n, i) => [n, gaFormatINR(i ? receivable.buckets[i - 1] : receivable.not_due_paise), gaFormatINR(i ? payable.buckets[i - 1] : payable.not_due_paise)])} />}>
      <div className="flex flex-col gap-1">
        <AgeBar label="Customers owe" side={receivable} opens="receivables?tab=ageing" onOpen={onOpen}
          note={receivable.on_account_paise ? `${gaFormatINR(receivable.on_account_paise)} received on account` : null} />
        <AgeBar label="You owe vendors" side={payable} opens="payables?tab=ageing" onOpen={onOpen}
          note={payable.on_account_paise ? `${gaFormatINR(payable.on_account_paise)} paid on account` : null} />
        <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 px-1.5 text-[11px] text-[#6E6E73]">
          {names.map((n, i) => <span key={n} className="flex items-center gap-1"><Swatch colour={AGE_COLOURS[i]} />{n}</span>)}
        </div>
      </div>
    </ChartCard>
  );
}

function ProfitByMonth({ data, onOpen, busy }) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState(null);
  const { months, profit_paise: profit } = data;
  const scale = gaChartScale(Math.min(0, ...profit), Math.max(0, ...profit));
  const f = frame(width, months.length, scale);
  const w = Math.max(4, Math.min(18, f.band - 12));
  const total = data.totals.profit_paise;
  return (
    <ChartCard title="Profit by month" sub={`Net profit or loss, ${monthSpan(months)}`} opens={plOf(data)} openLabel="Profit & Loss" onOpen={onOpen} busy={busy}
      figure={(
        <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#6E6E73]">
          <span>{gaShortDate(data.from)} to {gaShortDate(data.on)} <span className="text-base font-bold text-[#1D1D1F]">{gaFormatINR(total)}</span></span>
          <span className="flex items-center gap-1.5"><Swatch colour={PROFIT} />Profit</span>
          <span className="flex items-center gap-1.5"><Swatch colour={LOSS} />Loss</span>
        </div>
      )}
      table={<FigureTable caption="Net profit or loss by month" head={['Month', 'Profit or loss']} rows={months.map((m, i) => [m.label, gaFormatINR(profit[i])])} />}>
      <div ref={ref} className="relative" onPointerLeave={() => setHover(null)}>
        <svg width={width} height={H} role="img" aria-label="Net profit or loss by month">
          <Axes f={f} scale={scale} months={months} />
          {months.map((m, i) => {
            const d = barPath(f.cx(i) - w / 2, w, profit[i], f);
            return d ? <path key={m.key} d={d} fill={profit[i] >= 0 ? PROFIT : LOSS} opacity={hover == null || hover === i ? 1 : 0.55} /> : null;
          })}
          <HoverBands f={f} n={months.length} onHover={setHover} />
        </svg>
        {profit.every(v => v === 0) && <Nothing />}
        <Tip f={f} i={hover} width={width} title={hover == null ? '' : months[hover].label}
          rows={hover == null ? [] : [{ name: profit[hover] >= 0 ? 'Profit' : 'Loss', colour: profit[hover] >= 0 ? PROFIT : LOSS, value: profit[hover] }]} />
      </div>
    </ChartCard>
  );
}

export default function GatewayCharts({ bookId, on, from, onOpen }) {
  const { answer, busy, failed, reload } = useCharts(bookId, on, from);
  if (answer?.available === false) return null;
  if (!answer) {
    if (failed) {
      return (
        <div className="ci-form-panel mb-4 flex items-center justify-between gap-3 py-3">
          <span className="text-sm text-[#6E6E73]">The charts couldn't be loaded.</span>
          <Button size="sm" variant="secondary" onClick={reload}>Retry</Button>
        </div>
      );
    }
    return (
      <div aria-hidden className="mb-4 grid gap-4 lg:grid-cols-2">
        {[0, 1, 2, 3].map(i => <div key={i} className="ci-form-panel flex h-[262px] items-center justify-center text-xs text-[#86868B]">Drawing the charts…</div>)}
      </div>
    );
  }
  return (
    <section aria-label="Charts" className="mb-4 grid gap-4 lg:grid-cols-2">
      <SalesPurchases data={answer} onOpen={onOpen} busy={busy} />
      <CashBank data={answer} onOpen={onOpen} busy={busy} />
      <Owed data={answer} on={answer.on} onOpen={onOpen} busy={busy} />
      <ProfitByMonth data={answer} onOpen={onOpen} busy={busy} />
    </section>
  );
}
