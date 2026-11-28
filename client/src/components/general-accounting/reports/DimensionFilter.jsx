// DimensionFilter: a report's filter (Ctrl+F) — the lines tagged with one value of one of the book's dimensions (a department, a
// project, a branch …), read from GET /general-accounting/reports/dimensions. `value` is 'dimensionId:valueId' or ''. Enter or Ctrl+A
// applies; Esc closes. A filter in force is said above the report, with a way to clear it (DimensionChip).
import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, Field, Select } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';

const held = new Map();
export function useDimensions(bookId) {
  const [dims, setDims] = useState(() => held.get(bookId) ?? null);
  useEffect(() => {
    let live = true;
    api.get(`/general-accounting/reports/dimensions?book=${bookId}`)
      .then(a => { held.set(bookId, a.dimensions); if (live) setDims(a.dimensions); })
      .catch(() => { if (live) setDims([]); });
    return () => { live = false; };
  }, [bookId]);
  return dims;
}

export const gaDimLabel = (dims, value) => {
  const [d, v] = String(value || '').split(':').map(Number);
  const dim = (dims ?? []).find(x => x.id === d);
  const val = dim?.values.find(x => x.id === v);
  return dim && val ? `${dim.name}: ${val.name}` : value;
};

export default function DimensionFilter({ open, book, value, onApply, onClose }) {
  const dims = useDimensions(book.id);
  const [pick, setPick] = useState(value || '');
  useEffect(() => { if (open) setPick(value || ''); }, [open, value]);
  const apply = () => { onApply(pick); onClose(); };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Apply the filter', run: apply, inInputs: true }], { scope: 'Filter', enabled: open });
  if (!open) return null;
  const none = dims && !dims.some(d => d.values.length);
  return (
    <Modal open onClose={onClose} title="Filter · Ctrl+F"
      footer={<><Button variant="secondary" onClick={() => { onApply(''); onClose(); }}>Clear</Button><Button onClick={apply}>Apply</Button></>}>
      <form onSubmit={e => { e.preventDefault(); apply(); }} className="space-y-3">
        {none ? <p className="text-sm text-[#6E6E73]">This book has no dimensions with values yet (Planning).</p> : (
          <Field label="Only the lines tagged with">
            <Select autoFocus value={pick} onChange={e => setPick(e.target.value)}>
              <option value="">Every line (no filter)</option>
              {(dims ?? []).map(d => (
                <optgroup key={d.id} label={d.name}>
                  {d.values.map(v => <option key={v.id} value={`${d.id}:${v.id}`}>{v.name}</option>)}
                </optgroup>
              ))}
            </Select>
          </Field>
        )}
        <button type="submit" className="hidden">Apply</button>
      </form>
    </Modal>
  );
}

export function DimensionChip({ book, value, onClear }) {
  const dims = useDimensions(book.id);
  if (!value) return null;
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-[#0A84FF]/30 bg-[#E1EFFF] px-2.5 py-1 text-xs font-semibold text-[#0064D2]">
      {gaDimLabel(dims, value)}
      <button type="button" onClick={onClear} aria-label="Clear the filter" className="rounded-full p-0.5 hover:bg-white/60"><X size={12} /></button>
    </span>
  );
}
