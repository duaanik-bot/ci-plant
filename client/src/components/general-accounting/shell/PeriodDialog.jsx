// PeriodDialog: F2 (the current date) and Alt+F2 (the period) — S9, Tally's two date keys, kept for the browser tab's session
// through useGaPeriod (lib/general-accounting/period.js). The current date is what a new voucher opens on and what the Gateway
// counts "today" by; the period is what every screen opens on. A screen with a date or period of its own (a voucher form, a report)
// binds F2 itself and wins.
//
//   <PeriodDialog kind="date" onClose={…} />       <PeriodDialog kind="period" onClose={…} />
//
// Enter (or Ctrl+A, Tally's accept) sets it; Esc closes without a change. Dates are real days, written YYYY-MM-DD; a period
// whose start is after its end is refused in a sentence, never silently swapped.
import { useState } from 'react';
import { Button, Field, Input } from '../../ui.jsx';
import Modal from './GaDialog.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaLongDate, gaPeriodPresets, gaShortDate } from './model.js';

const isDay = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`))
  && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

export default function PeriodDialog({ kind = 'date', onClose }) {
  const period = useGaPeriod();
  const [date, setDate] = useState(period.date);
  const [from, setFrom] = useState(period.from);
  const [to, setTo] = useState(period.to);
  const problem = kind === 'date'
    ? (isDay(date) ? '' : 'Enter a real date.')
    : (!isDay(from) || !isDay(to) ? 'Enter two real dates.' : from > to ? 'The period starts after it ends.' : '');

  const accept = () => {
    if (problem) return;
    if (kind === 'date') period.setDate(date); else period.setPeriod(from, to);
    onClose();
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Accept', run: accept, inInputs: true }], { scope: kind === 'date' ? 'Current date' : 'Period' });

  const submit = e => { e.preventDefault(); accept(); };
  return (
    <Modal open onClose={onClose} title={kind === 'date' ? 'Current date · F2' : 'Period · Alt+F2'}
      footer={<>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={accept} disabled={Boolean(problem)}>Accept</Button>
      </>}>
      <form onSubmit={submit} className="space-y-3">
        {kind === 'date' ? (
          <>
            <Field label="Current date" hint={isDay(date) ? gaLongDate(date) : undefined}>
              <Input type="date" autoFocus value={date} onChange={e => setDate(e.target.value)} />
            </Field>
            <p className="text-xs text-[#6E6E73]">New vouchers open on this date, and the Gateway counts its day by it.</p>
          </>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3">
              <Field label="From"><Input type="date" autoFocus value={from} onChange={e => setFrom(e.target.value)} /></Field>
              <Field label="To"><Input type="date" value={to} onChange={e => setTo(e.target.value)} /></Field>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {gaPeriodPresets(period.date).map(p => (
                <button key={p.id} type="button" onClick={() => { setFrom(p.from); setTo(p.to); }}
                  className={`rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${from === p.from && to === p.to ? 'bg-[#1D1D1F] text-white' : 'bg-[#1D1D1F]/[0.05] text-[#6E6E73] hover:text-[#1D1D1F]'}`}>
                  {p.label}
                </button>
              ))}
            </div>
            <p className="text-xs text-[#6E6E73]">{isDay(from) && isDay(to) && !problem ? `${gaShortDate(from)} to ${gaShortDate(to)}: ` : ''}every screen opens on this period; a report can still choose its own.</p>
          </>
        )}
        {problem && <p className="text-xs font-semibold text-[#B81F16]">{problem}</p>}
        <button type="submit" hidden aria-hidden tabIndex={-1} />
      </form>
    </Modal>
  );
}
