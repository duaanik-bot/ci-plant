// Compliance — the small pieces every Compliance screen shares (design 2026-11-20 §8.3; master design §3, §8): amounts and counts that
// drill to their vouchers, the confidence and status chips, the period picker, the "prepared, never filed" and "format to confirm"
// lines, and a JSON download. The right-side drawer and the key bar are the shell's shared ones (components/general-accounting/shell/
// Drawer.jsx and KeyBar.jsx).
//
// ComplianceContext carries what every tab needs from the page: the login and book, `can`, and the two doors to the books behind a
// figure — drill(title, ids, documents) opens the list of vouchers behind it, openVoucher(id) opens one voucher (VoucherDetail) — and
// openTab(key), which moves the page to another of its tabs.
//
// The GST portal link's shared pieces (design 2026-11-21, plan Task 3) are here too, for its two screens (GstLinkPanel.jsx on
// Connectors, GstLinkBar.jsx on GST returns): the TEST badge, a tone chip, the line that says a refusal beside the action, and the two
// hooks every link call goes through — useLinkKey (one idempotency key per action) and useLinkCall (runs the call, keeps what went wrong).
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, BadgeCheck, Info } from 'lucide-react';
import { DataTable, Field } from '../../ui.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import {
  GA_CONFIDENCE, GA_ITEM_STATUSES, GA_PREPARED_NOTE, gaFyOfDay, gaPeriodOf, gaQuarterKeyOf,
} from '../../../lib/general-accounting/compliance.js';
import { gaLinkKey, gaLinkProblem } from '../../../lib/general-accounting/gstLink.js';

export const ComplianceContext = createContext(null);
export const useCompliance = () => useContext(ComplianceContext) || {};

// ── Figures ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export const Money = ({ paise, drcr = false, className = '' }) => (
  <span className={`whitespace-nowrap tabular-nums ${className}`}>{gaFormatINR(paise, { drcr })}</span>
);

// A figure that drills to the vouchers behind it. With no vouchers it is plain text: nothing to open.
export function Drill({ ids, title, docs, children, className = '' }) {
  const { drill } = useCompliance();
  const list = Array.isArray(ids) ? ids : [];
  if (!list.length || !drill) return <span className={`tabular-nums ${className}`}>{children}</span>;
  return (
    <button type="button" onClick={() => drill(title, list, docs)} title={`Open the ${list.length === 1 ? 'voucher' : `${list.length} vouchers`} behind this`}
      className={`tabular-nums text-brand-600 underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0A84FF]/40 ${className}`}>
      {children}
    </button>
  );
}

// The vouchers of a list of rows, by id, in the shape the drill list names them by.
export const docsOf = rows => Object.fromEntries((rows || []).filter(r => r && r.voucher_id != null).map(r => [r.voucher_id, {
  voucher_id: r.voucher_id, number: r.number, voucher_date: r.voucher_date ?? r.date ?? null, voucher_type: r.voucher_type ?? null,
  party_name: r.party_name ?? null, party_gstin: r.party_gstin ?? r.gstin ?? null, total_paise: r.total_paise ?? r.value_paise ?? null,
}]));

// Hand the page the vouchers this screen shows, so the drill list can name them. `make` builds the map (docsOf, or a return's own
// `documents`), memoised on `deps`: a new map every render would hand the page a new state every render.
export function useShareDocuments(make, deps) {
  const { setDocuments } = useCompliance();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const map = useMemo(make, deps);
  useEffect(() => { if (map) setDocuments?.(map); }, [map, setDocuments]);
}

// The five tax heads of a row, each drilling to the row's vouchers.
export const HEAD_COLS = [
  ['taxable_value_paise', 'Taxable value'], ['igst_paise', 'IGST'], ['cgst_paise', 'CGST'], ['sgst_paise', 'SGST'], ['cess_paise', 'Cess'],
];
export const headColumns = (title, { ids = r => r.voucher_ids, docs } = {}) => HEAD_COLS.map(([key, label]) => ({
  key, label, align: 'right', card: 'metric', sortValue: r => r[key] ?? 0, export: r => (r[key] ?? 0) / 100,
  render: r => <Drill ids={ids(r)} docs={docs} title={`${typeof title === 'function' ? title(r) : title} · ${label}`}><Money paise={r[key] ?? 0} /></Drill>,
}));

// A plain, Tally-like summary: Particulars · Count · the five heads (or the columns given), every count and amount a drill.
export function SectionTable({ rows, columns = HEAD_COLS, countLabel = 'Documents', empty = 'Nothing in this period.', docs }) {
  return (
    <div className="overflow-x-auto rounded-2xl border border-[#1D1D1F]/[0.07] bg-white/70">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-[#1D1D1F]/[0.07] text-left text-xs uppercase tracking-wider text-slate-500">
            <th className="px-3 py-2 font-semibold">Particulars</th>
            {countLabel && <th className="px-3 py-2 text-right font-semibold">{countLabel}</th>}
            {columns.map(([key, label]) => <th key={key} className="px-3 py-2 text-right font-semibold">{label}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && <tr><td colSpan={columns.length + 2} className="px-3 py-6 text-center text-slate-400">{empty}</td></tr>}
          {rows.map(r => (
            <tr key={r.key} className={`border-b border-[#1D1D1F]/[0.04] last:border-0 ${r.total ? 'font-semibold' : ''}`}>
              <td className="px-3 py-2"><div className={r.indent ? 'pl-4' : ''}>{r.label}</div>{r.hint && <div className="text-xs font-normal text-slate-400">{r.hint}</div>}</td>
              {countLabel && <td className="px-3 py-2 text-right"><Drill ids={r.ids} docs={docs} title={r.label}>{r.count ?? (r.ids ? r.ids.length : '—')}</Drill></td>}
              {columns.map(([key]) => (
                <td key={key} className="px-3 py-2 text-right">
                  {r[key] == null ? <span className="text-slate-300">—</span> : <Drill ids={r.ids} docs={docs} title={r.label}><Money paise={r[key]} drcr={r.drcr} /></Drill>}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// The vouchers behind a figure: number (opens the voucher), date, type, party, GSTIN and value.
export function VoucherList({ ids, documents }) {
  const { openVoucher } = useCompliance();
  const rows = (ids || []).map(id => documents?.[id] ?? { voucher_id: id, number: `Voucher ${id}` });
  const columns = [
    { key: 'number', label: 'Voucher', card: 'title', render: r => (
      <button type="button" className="font-semibold text-brand-600 hover:underline" onClick={() => openVoucher?.(r.voucher_id)}>{r.number || `#${r.voucher_id}`}</button>) },
    { key: 'voucher_date', label: 'Date', card: 'metric' },
    { key: 'voucher_type', label: 'Type', card: 'metric', render: r => (r.voucher_type || '').replace(/_/g, ' ') },
    { key: 'party_name', label: 'Party', card: 'subtitle' },
    { key: 'party_gstin', label: 'GSTIN', render: r => <span className="font-mono text-xs">{r.party_gstin || '—'}</span> },
    { key: 'total_paise', label: 'Value', align: 'right', card: 'metric', render: r => <Money paise={r.total_paise} /> },
  ];
  return <DataTable columns={columns} rows={rows} getRowId={r => r.voucher_id} empty="No vouchers." dense serialNumber={false} />;
}

// ── Chips and lines ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

export function ConfidenceBadge({ confidence }) {
  const verified = confidence === 'verified';
  return (
    <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1 ring-inset
      ${verified ? 'bg-emerald-50 text-emerald-700 ring-emerald-200' : 'bg-amber-50 text-amber-800 ring-amber-200'}`}>
      {verified ? <BadgeCheck size={12} /> : <AlertTriangle size={12} />}
      {GA_CONFIDENCE[confidence] || 'Needs professional confirmation'}
    </span>
  );
}

const ITEM_TONES = {
  upcoming: 'bg-slate-100 text-slate-700', in_preparation: 'bg-sky-50 text-sky-700', prepared: 'bg-indigo-50 text-indigo-700',
  filed_outside: 'bg-emerald-50 text-emerald-700', filed_confirmed: 'bg-emerald-100 text-emerald-800', not_applicable: 'bg-gray-100 text-gray-500',
};
export function ItemStatus({ item }) {
  const overdue = item?.overdue;
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold
      ${overdue ? 'bg-red-50 text-red-700' : ITEM_TONES[item?.status] || 'bg-gray-100 text-gray-600'}`}>
      <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-current opacity-70" />
      {overdue ? `Overdue · ${GA_ITEM_STATUSES[item.status]}` : GA_ITEM_STATUSES[item?.status] || item?.status}
    </span>
  );
}

export function Note({ tone = 'info', children, className = '' }) {
  const tones = {
    info: 'border-sky-100 bg-sky-50/70 text-sky-900', warn: 'border-amber-200 bg-amber-50/80 text-amber-900', quiet: 'border-[#1D1D1F]/[0.06] bg-white/60 text-slate-600',
  };
  const Icon = tone === 'warn' ? AlertTriangle : Info;
  return (
    <div className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs leading-relaxed ${tones[tone] || tones.info} ${className}`}>
      <Icon size={14} className="mt-0.5 shrink-0" />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

export const PreparedNote = ({ text = GA_PREPARED_NOTE }) => <Note tone="quiet">{text}</Note>;

export function ProblemList({ problems }) {
  if (!problems?.length) return null;
  return (
    <Note tone="warn">
      <ul className="list-disc space-y-0.5 pl-4">{problems.map((p, i) => <li key={`${p.code}-${p.voucher_id ?? i}`}>{p.message}</li>)}</ul>
    </Note>
  );
}

// ── Periods ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

// The months and quarters to pick from: the session's financial year (useGaPeriod) and the one before, newest first.
export function usePeriodChoices({ quarters = true, months = true, years = false } = {}) {
  const { date } = useGaPeriod();
  return useMemo(() => {
    const fy = gaFyOfDay(date);
    const out = [];
    for (const start of [fy.start, fy.start - 1]) {
      const label = `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
      if (years) out.push({ value: label, label: `FY ${label}` });
      if (quarters) for (const q of [4, 3, 2, 1]) out.push({ value: `${label}-Q${q}`, label: gaPeriodOf(`${label}-Q${q}`).label });
      if (months) for (const m of gaPeriodOf(label).months.slice().reverse()) out.push({ value: m, label: gaPeriodOf(m).label });
    }
    return out;
  }, [date, quarters, months, years]);
}
// The period a return screen opens on: the month before the session's date (the one whose return falls due next), or its quarter.
export function defaultPeriod(date, kind = 'month') {
  const [y, m] = date.split('-').map(Number);
  const prev = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
  return kind === 'quarter' ? gaQuarterKeyOf(`${prev}-01`) : kind === 'year' ? gaFyOfDay(date).label : prev;
}

export function PeriodSelect({ value, onChange, label = 'Period', choices }) {
  return (
    <Field label={label} className="w-56">
      <select value={value} onChange={e => onChange(e.target.value)}
        className="h-10 w-full rounded-xl border border-[#1D1D1F]/[0.10] bg-white/75 px-3 text-sm font-medium text-[#1D1D1F] outline-none focus:border-[#0A84FF] focus:ring-[3px] focus:ring-[#0A84FF]/25">
        {choices.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
      </select>
    </Field>
  );
}

// ── Files ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

export function downloadJson(fileName, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

// A file's SHA-256 in hex, for an import's fingerprint (the browser's own crypto; nothing leaves the machine).
export async function sha256Of(file) {
  const buf = await file.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// A spreadsheet or CSV read into rows of cells (exceljs, loaded on demand), or a JSON file parsed.
export async function readTableFile(file) {
  const name = (file.name || '').toLowerCase();
  if (name.endsWith('.json')) return { format: 'json', data: JSON.parse(await file.text()) };
  if (name.endsWith('.csv') || name.endsWith('.txt')) {
    const text = await file.text();
    const rows = text.split(/\r?\n/).filter(l => l.trim()).map(line => {
      const cells = [];
      let cur = '';
      let quoted = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (quoted) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i += 1; } else if (ch === '"') quoted = false; else cur += ch; }
        else if (ch === '"') quoted = true;
        else if (ch === ',' || ch === '\t' || ch === '^') { cells.push(cur); cur = ''; }
        else cur += ch;
      }
      cells.push(cur);
      return cells;
    });
    return { format: name.endsWith('.txt') ? 'txt' : 'csv', data: rows };
  }
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await file.arrayBuffer());
  const rows = [];
  wb.worksheets.forEach(ws => ws.eachRow({ includeEmpty: false }, row => {
    rows.push(row.values.slice(1).map(v => (v && typeof v === 'object' && 'result' in v ? v.result : v && typeof v === 'object' && 'text' in v ? v.text : v)));
  }));
  return { format: 'xlsx', data: rows };
}

// Whether the login may export (the grant's flag); a screen offers its downloads only then.
export const useCanExport = () => useCompliance().book?.can_export === true;

// A small hook: state that follows a prop when it changes (a period from the session, say), and is the screen's own after.
export function useFollow(value) {
  const [v, setV] = useState(value);
  useEffect(() => { setV(value); }, [value]);
  return [v, setV];
}

// ── The GST portal link ──────────────────────────────────────────────────────────────────────────────────────────────────────────

// The colours of a link tone (gstLink.js names them). Literal class strings: Tailwind keeps only the classes it can see.
const LINK_TONES = {
  good: 'bg-emerald-50 text-emerald-700 ring-emerald-200', warn: 'bg-amber-50 text-amber-800 ring-amber-200', bad: 'bg-red-50 text-red-700 ring-red-200',
  info: 'bg-sky-50 text-sky-700 ring-sky-200', muted: 'bg-gray-100 text-gray-600 ring-gray-200', test: 'bg-amber-100 text-amber-900 ring-amber-300',
  live: 'bg-emerald-100 text-emerald-800 ring-emerald-300',
};
export function LinkChip({ tone = 'muted', title, children }) {
  return (
    <span title={title} className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1 ring-inset ${LINK_TONES[tone] || LINK_TONES.muted}`}>
      {children}
    </span>
  );
}

// TEST, on every result of the link's test and sandbox modes (gstLink.js gaShowsTest): nothing real was sent, filed or confirmed.
export function TestBadge({ className = '' }) {
  return (
    <span title="Test mode or the GSP's sandbox: nothing real was sent, filed or confirmed"
      className={`inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[10px] font-bold uppercase leading-none tracking-wider ring-1 ring-inset ${LINK_TONES.test} ${className}`}>
      TEST
    </span>
  );
}

// What went wrong with a link call (useLinkCall's `problem`), said beside the action — TEST when the refusal came from a test system.
// `children` are what the screen offers next (Record the filing, Check again…).
export function LinkProblem({ problem, children }) {
  if (!problem) return null;
  return (
    <Note tone="warn">
      <span>{problem.text}</span>{problem.test && <TestBadge className="ml-1.5 align-middle" />}
      {children && <div className="mt-2 flex flex-wrap items-center gap-2">{children}</div>}
    </Note>
  );
}

// One idempotency key for one action of the link (gstLink.js gaLinkKey): made once, when the dialog or bar that offers the action mounts
// (a bar is mounted afresh for each month, so a month's send never carries another's key); current() is the key to send — the same one on
// every retry of the action — and renew() makes the next, once the action has its answer (useLinkCall calls it). Kept in a ref, so a press
// reads the key of that moment, never a render's stale copy.
export function useLinkKey(prefix) {
  const ref = useRef(null);
  if (ref.current == null) ref.current = gaLinkKey(prefix);
  return useMemo(() => ({ current: () => ref.current, renew: () => { ref.current = gaLinkKey(prefix); } }), [prefix]);
}

// A link call from a screen: run(call, holder) runs call(key) — the key of `holder` (useLinkKey), or none — and answers { ok, out, problem }.
// What went wrong is kept in `problem` (gstLink.js gaLinkProblem) for the screen to say beside the action (LinkProblem): every refusal is
// said where the person pressed, the ones api.js leaves to the screen (HANDLED_BY) and the ones it toasts alike, and a connection that
// dropped is said by useNoAnswer too. The key is renewed once the action has its answer, or once the GST system's refusal or silence has
// used it up; any other failure keeps it, so the retry is the same request and never a second send.
export function useLinkCall() {
  const noAnswer = useNoAnswer();
  const [problem, setProblem] = useState(null);
  const run = useCallback(async (call, holder = null) => {
    setProblem(null);
    try {
      const out = await call(holder ? holder.current() : undefined);
      holder?.renew();
      return { ok: true, out, problem: null };
    } catch (e) {
      noAnswer(e);
      const problem = gaLinkProblem(e);
      if (problem.keySpent) holder?.renew();
      setProblem(problem);
      return { ok: false, out: null, problem };
    }
  }, [noAnswer]);
  return { problem, setProblem, run };
}
