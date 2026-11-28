// StatementTable: a statement's rows as Tally lays them — the particulars, indented by depth, and a figure per column, right-aligned in
// tabular numerals — and nothing else (MASTER §8: plain and quiet). Every figure is a link: a click, or Enter on the row, drills
// (a group or a line opens and folds, a ledger opens its statement, a figure its report). The rows take the keyboard: Up and Down walk
// them, Enter drills, Shift+Enter (or Alt+Enter) opens or folds the row, Space selects it. Ctrl+R (hide) and Ctrl+U / Alt+U (restore)
// are the report's, on the row that has the focus (`onFocusRow`).
//
//   <StatementTable columns={[{ key, label }]} rows={rows} detailed hidden={[]} folded={set} onToggleFold={key => …}
//                   selected={set} onToggleSelect={key => …} onDrill={(row, col) => …} onFocusRow={row => …} drcr={false}
//                   footer={[{ label, values }]} caption="Liabilities" />
//
// Rows are { key, label, kind ('heading' | 'group' | 'line' | 'ledger' | 'figure' | 'balance'), depth, values, hint, unmapped }.
import { useMemo, useRef } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { gaFigure, gaHasChildren, gaVisibleRows } from '../../../lib/general-accounting/reports-ext.js';

const ROW_TONE = {
  heading: 'text-[11px] font-bold uppercase tracking-[0.08em] text-[#6E6E73]',
  group: 'font-semibold text-[#1D1D1F]',
  line: 'font-semibold text-[#1D1D1F]',
  ledger: 'text-[#1D1D1F]',
  figure: 'italic text-[#1D1D1F]',
  balance: 'font-semibold text-[#1D1D1F]',
};

export default function StatementTable({
  columns, rows, detailed = true, hidden = [], folded = new Set(), onToggleFold, selected = new Set(), onToggleSelect,
  onDrill, onFocusRow, drcr = false, footer = [], caption, empty = 'Nothing to show for this period.',
}) {
  const body = useRef(null);
  // Which rows have rows beneath them, read on all the rows (a folded row still has them).
  const parents = useMemo(() => new Set(rows.filter((r, i) => gaHasChildren(rows, i)).map(r => r.key)), [rows]);
  const shown = useMemo(() => gaVisibleRows(rows, { detailed, hidden, folded }), [rows, detailed, hidden, folded]);

  const move = (e, step) => {
    const list = [...(body.current?.querySelectorAll('tr[data-row]') ?? [])];
    const at = list.indexOf(e.currentTarget);
    const next = list[at + step];
    if (next) { e.preventDefault(); next.focus(); }
  };
  const onKey = (e, row) => {
    if (e.target !== e.currentTarget) return;          // a key on a figure's own button is the button's
    if (e.key === 'ArrowDown') move(e, 1);
    else if (e.key === 'ArrowUp') move(e, -1);
    else if (e.key === 'Enter' && (e.shiftKey || e.altKey)) {
      if (parents.has(row.key)) { e.preventDefault(); onToggleFold?.(row.key); }
    } else if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); onDrill?.(row, 0); }
    else if (e.key === ' ' || e.key === 'Spacebar') { e.preventDefault(); onToggleSelect?.(row.key); }
  };

  return (
    <div className="ci-data-panel overflow-x-auto print:overflow-visible">
      <table className="w-full border-collapse text-sm tabular-nums">
        {caption && <caption className="px-3 pt-3 text-left text-xs font-bold uppercase tracking-[0.08em] text-[#6E6E73]">{caption}</caption>}
        <thead>
          <tr className="border-b border-[#1D1D1F]/[0.08] text-left text-[11px] font-semibold uppercase tracking-[0.06em] text-[#86868B]">
            <th className="px-3 py-2 font-semibold">Particulars</th>
            {columns.map(c => <th key={c.key} className="whitespace-nowrap px-3 py-2 text-right font-semibold">{c.label}</th>)}
          </tr>
        </thead>
        <tbody ref={body}>
          {shown.length === 0 && (
            <tr><td colSpan={columns.length + 1} className="px-3 py-10 text-center text-sm text-[#86868B]">{empty}</td></tr>
          )}
          {shown.map(row => {
            const isParent = parents.has(row.key);
            const open = isParent && !folded.has(row.key);
            const picked = selected.has(row.key);
            const pad = { paddingLeft: `${0.75 + (row.depth ?? 0) * 1.1}rem` };
            const Caret = open ? ChevronDown : ChevronRight;
            return (
              <tr key={row.key} data-row tabIndex={0} aria-selected={picked || undefined}
                onKeyDown={e => onKey(e, row)} onFocus={() => onFocusRow?.(row)}
                className={`group border-b border-[#1D1D1F]/[0.04] outline-none last:border-0 focus:bg-[#0A84FF]/[0.06] focus:ring-1 focus:ring-inset focus:ring-[#0A84FF]/30
                  ${row.kind === 'balance' ? 'border-t border-t-[#1D1D1F]/[0.10]' : ''} ${picked ? 'bg-[#E1EFFF]/70' : ''}`}>
                <td className={`py-1.5 pr-3 ${ROW_TONE[row.kind] ?? ''}`} style={pad}>
                  <span className="flex items-center gap-1.5">
                    {isParent ? (
                      <button type="button" tabIndex={-1} aria-expanded={open} aria-label={open ? 'Fold' : 'Open'} onClick={() => onToggleFold?.(row.key)}
                        className="-ml-1 rounded p-0.5 text-[#B8B8BD] hover:text-[#515154] print:hidden">
                        <Caret size={13} />
                      </button>
                    ) : <span className="w-3 print:hidden" aria-hidden />}
                    <button type="button" tabIndex={-1} onClick={() => onDrill?.(row, 0)}
                      className={`min-w-0 break-words text-left ${row.kind === 'ledger' || row.ledger_id ? 'hover:text-brand-600 hover:underline' : ''}`}>
                      {row.label}
                    </button>
                    {row.hint && <span className="hidden text-[11px] font-normal not-italic text-[#86868B] group-hover:inline">{row.hint}</span>}
                    {row.unmapped && <span className="rounded-full bg-amber-100 px-1.5 text-[10px] font-semibold not-italic text-amber-800">not mapped</span>}
                  </span>
                </td>
                {columns.map((c, i) => {
                  // A nil figure is left blank, as Tally leaves it (and the trial balance does); a balancing row still says ₹0.00.
                  const v = row.values?.[i] === 0 && row.kind !== 'balance' ? null : row.values?.[i];
                  return (
                    <td key={c.key} className={`whitespace-nowrap px-3 py-1.5 text-right ${row.kind === 'group' || row.kind === 'line' || row.kind === 'balance' ? 'font-semibold' : ''}`}>
                      {v == null ? '' : (
                        <button type="button" tabIndex={-1} onClick={() => onDrill?.(row, i)}
                          className={`rounded px-1 text-right hover:bg-[#0A84FF]/[0.08] hover:text-brand-600 ${v < 0 && !drcr ? 'text-red-700' : ''}`}>
                          {gaFigure(v, { drcr })}
                        </button>
                      )}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
        {footer.length > 0 && (
          <tfoot>
            {footer.map(f => (
              <tr key={f.label} className="border-t-2 border-[#1D1D1F]/[0.12] font-bold text-[#1D1D1F]">
                <td className="px-3 py-2">{f.label}</td>
                {columns.map((c, i) => <td key={c.key} className="whitespace-nowrap px-3 py-2 text-right">{gaFigure(f.values?.[i] ?? null, { drcr })}</td>)}
              </tr>
            ))}
          </tfoot>
        )}
      </table>
    </div>
  );
}
