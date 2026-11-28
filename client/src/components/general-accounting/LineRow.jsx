// LineRow: one line of the voucher entry grid (VoucherForm). The ledger, the Dr and Cr cells and a remove button, and under them the line
// narration and, on a party's ledger, the bill reference, bill date and due date. It holds no state: the form owns the lines.
//
// Every cell carries data-ga-line (the line's React key) and data-ga-cell (which cell). The cells the Enter key walks (the ledger, Dr,
// Cr and the bill fields, but not the line narration) also carry data-ga-field. The form finds a cell to focus, and the last field of the
// last line, by those attributes, so they are part of this component's contract.
//
//   number   how the server will count this line (blank rows are not lines), 0 for a blank row; the row shows a dot for 0
//   label    what a screen reader calls it: the number, or the row's place when it has none
//   ledger   the ledger picked on this line (from the book's list), which says whether the bill fields show
//   onEdit(cell, change)   a cell was changed: `change` is the new field values, or a function from the line to the new line
//   onSettle()             an amount cell was left: its text is tidied or marked unreadable
//   onPick(id, ledger)     a ledger was picked, or cleared (null)
//
// The Planning slice's additions (design 2026-11-20 §8.1, master design §8 item 4):
//   dimensions   the book's dimensions with their values: a picker for each switched-on one (planning/DimsPicker), shown once the line
//                has a ledger (Tally's cost centres come up only where they apply), the line's
//                `dims` its value; the ones `asked` (a Set of dimension ids: those the ledger's nature asks for) are on the Enter
//                walk and, left empty, marked as a warning (never a refusal)
//   onDims(dims, dimensionId)   a dimension was picked or cleared
//   balance      the picked ledger's current balance as the form says it ('₹1,234.00 Dr', 'Nil'), shown under the ledger: Tally's Cur Bal
//   canCreateLedger, onLedgerCreated   Alt+C in the ledger picker makes a ledger on the fly (LedgerPicker)
//   onCreateLedger(name)   the form opens that create form itself (its keys stand back while it is up); `name` is what was typed
// The dimension pickers carry data-ga-line themselves (not the row's `common` spread, which is the six cells above).
import { X } from 'lucide-react';
import { Input } from '../ui.jsx';
import { gaSetAmount } from '../../lib/general-accounting/voucher.js';
import LedgerPicker from './LedgerPicker.jsx';
import DimsPicker from './planning/DimsPicker.jsx';

// The grid the header, the rows and the totals share, so their columns line up.
export const LINE_GRID = 'grid grid-cols-[2rem_minmax(0,1fr)_8.5rem_8.5rem_2rem] items-start gap-x-2 gap-y-1';
export const cellProblem = text => <span className="mt-0.5 block text-[11px] leading-snug text-red-600">{text}</span>;
export const redRing = bad => (bad ? '!border-red-400 !ring-2 !ring-red-200' : '');

export default function LineRow({
  line, label, number, ledger, ledgers, bookId, canRemove, onPick, onEdit, onSettle, onRemove,
  dimensions = [], asked = null, onDims, balance = null, canCreateLedger = false, onLedgerCreated, onCreateLedger,
}) {
  const billing = Boolean(ledger?.is_party) || Boolean(line.bill_ref || line.bill_date || line.due_date);
  const lacking = ledger && asked ? dimensions.filter(d => asked.has(d.id) && !(line.dims && line.dims[String(d.id)])) : [];
  const common = { 'data-ga-line': line.key };
  const problems = { debit: line.debit_error || line.server?.debit_paise, credit: line.credit_error || line.server?.credit_paise };

  return (
    <div className={`${LINE_GRID} py-2`}>
      <span className="pt-2.5 text-right text-xs tabular-nums text-slate-400">{number || '·'}</span>
      <div className="min-w-0">
        <LedgerPicker bookId={bookId} ledgers={ledgers} manualOnly value={line.ledger_id}
          aria-label={`Line ${label} ledger`} data-ga-field="ledger" data-ga-cell="ledger" {...common}
          className={redRing(line.server?.ledger_id)} onChange={onPick} canCreate={canCreateLedger} onCreated={onLedgerCreated}
          onCreate={onCreateLedger} />
        {line.server?.ledger_id && cellProblem(line.server.ledger_id)}
        {ledger && balance && <span className="mt-0.5 block text-[11px] tabular-nums text-[#86868B]">Cur Bal {balance}</span>}
      </div>
      {['debit', 'credit'].map(side => (
        <div key={side} className="min-w-0">
          <Input value={line[`${side}_text`]} inputMode="decimal" autoComplete="off" placeholder="0.00"
            aria-label={`Line ${label} ${side}`} aria-invalid={Boolean(problems[side])}
            data-ga-field={side} data-ga-cell={side} {...common}
            className={`text-right tabular-nums ${redRing(problems[side])}`}
            onChange={e => onEdit(side, l => gaSetAmount(l, side, e.target.value))}
            onBlur={onSettle} />
          {problems[side] && cellProblem(problems[side])}
        </div>
      ))}
      <button type="button" aria-label={`Remove line ${label}`} title="Remove this line" onClick={onRemove} disabled={!canRemove}
        className="mt-1.5 flex h-7 w-7 items-center justify-center rounded-full text-[#86868B] transition hover:bg-red-50 hover:text-red-600 disabled:opacity-30 touch:h-10 touch:w-10">
        <X size={14} />
      </button>

      <div className="col-span-3 col-start-2 mt-1 flex flex-wrap items-start gap-2">
        <div className="min-w-[12rem] flex-1">
          <Input value={line.narration} placeholder="Line narration (optional)" aria-label={`Line ${label} narration`}
            data-ga-cell="narration" {...common} className={`!h-9 text-xs ${redRing(line.server?.narration)}`}
            onChange={e => onEdit('narration', { narration: e.target.value })} />
          {line.server?.narration && cellProblem(line.server.narration)}
        </div>
        {billing && (
          <>
            <div className="w-36">
              <Input value={line.bill_ref} placeholder="Bill ref" maxLength={100} aria-label={`Line ${label} bill reference`}
                data-ga-field="bill_ref" data-ga-cell="bill_ref" {...common} className={`!h-9 text-xs ${redRing(line.server?.bill_ref)}`}
                onChange={e => onEdit('bill_ref', { bill_ref: e.target.value })} />
              {line.server?.bill_ref && cellProblem(line.server.bill_ref)}
            </div>
            <div className="w-36" title="Bill date">
              <Input type="date" value={line.bill_date} aria-label={`Line ${label} bill date`}
                data-ga-field="bill_date" data-ga-cell="bill_date" {...common} className={`!h-9 text-xs ${redRing(line.server?.bill_date)}`}
                onChange={e => onEdit('bill_date', { bill_date: e.target.value })} />
              {line.server?.bill_date && cellProblem(line.server.bill_date)}
            </div>
            <div className="w-36" title="Due date">
              <Input type="date" value={line.due_date} aria-label={`Line ${label} due date`}
                data-ga-field="due_date" data-ga-cell="due_date" {...common} className={`!h-9 text-xs ${redRing(line.server?.due_date)}`}
                onChange={e => onEdit('due_date', { due_date: e.target.value })} />
              {line.server?.due_date && cellProblem(line.server.due_date)}
            </div>
          </>
        )}
        {(ledger || Object.keys(line.dims ?? {}).length > 0) && (
          <DimsPicker dimensions={dimensions} dims={line.dims} asked={asked} lineKey={line.key} label={label} onChange={onDims} />
        )}
        {lacking.length > 0 && (
          <span className="self-center text-[11px] font-medium text-amber-700">
            {lacking.map(d => d.name).join(' and ')} asked for on this line
          </span>
        )}
      </div>
    </div>
  );
}
