// DimsPicker: the dimensions of one line (design 2026-11-20 §8.1): a small picker for each switched-on dimension of the book (Department,
// Project…), each offering that dimension's switched-on values. A line's dimensions start from its ledger's default_dims (the voucher
// form fills them in); a dimension the line's nature asks for (required_on) is marked, and left empty it is a warning, never a refusal.
//
//   <DimsPicker dimensions={dims} dims={line.dims} asked={new Set([4])} onChange={next => …} lineKey={line.key} label="2" />
//
// Each picker carries data-ga-line and data-ga-cell="dim-<id>" (the voucher form finds a cell by them), and a picker for a dimension the
// line is asked for and that is still empty also carries data-ga-field, so Enter walks through it (the rest are reached with Tab or the
// mouse): Tally's cost centre allocation, which comes up only where it applies.
import { Select } from '../../ui.jsx';
import { gaDimsForApi } from '../../../lib/general-accounting/planning.js';

export default function DimsPicker({ dimensions, dims, asked, onChange, lineKey, label, compact = true, disabled = false }) {
  const live = (dimensions ?? []).filter(d => d.active !== false && (d.values ?? []).some(v => v.active !== false));
  if (!live.length) return null;
  const tagged = gaDimsForApi(dims);
  return live.map(d => {
    const required = Boolean(asked?.has?.(d.id));
    const value = tagged[String(d.id)] ?? '';
    const options = (d.values ?? []).filter(v => v.active !== false || v.id === value).map(v => ({
      value: v.id, label: v.active === false ? `${v.name} (switched off)` : v.name, search: [v.name, v.code].filter(Boolean).join(' '),
    }));
    const missing = required && value === '';
    // On the Enter walk only while it is asked for and still empty: a picker that opens on Enter takes its first value on the next
    // Enter, which must never replace a value the line already has (its ledger's default, say).
    const walk = missing ? { 'data-ga-field': 'dim' } : {};
    return (
      <div key={d.id} className={compact ? 'w-40' : 'min-w-[12rem] flex-1'} title={missing ? `${d.name} is asked for on this line` : d.name}>
        <Select options={options} value={value} disabled={disabled}
          placeholder={`${d.name}${required ? ' (asked for)' : ''}`}
          aria-label={`Line ${label} ${d.name}`} data-ga-line={lineKey} data-ga-cell={`dim-${d.id}`} {...walk}
          className={`${compact ? '!h-9 text-xs' : ''} ${missing ? '!border-amber-300 !ring-2 !ring-amber-100' : ''}`}
          onChange={e => {
            const next = { ...tagged };
            if (e.target.value === '' || e.target.value == null) delete next[String(d.id)];
            else next[String(d.id)] = Number(e.target.value);
            onChange?.(next, d.id);
          }} />
      </div>
    );
  });
}
