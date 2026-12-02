// The daily self-check's alarm, on the Planning page (GET /sheet-unit-alarms,
// server/src/sheet-units-scan.js — the same scan as `npm run check:units`).
// Lists every plan and job card still to be CUT whose parent sheets do not add
// up against today's masters, so the plan is re-locked before board leaves the
// store. Silent when everything adds up; a failed fetch stays silent too — the
// server gates refuse the bad figure at mint, finalise and issue regardless.
import { useEffect, useState } from 'react';
import { api } from '../api.js';

export default function SheetUnitAlarm() {
  const [data, setData] = useState(null);
  useEffect(() => {
    let live = true;
    const load = () => api.get('/sheet-unit-alarms').then(d => { if (live) setData(d); }).catch(() => {});
    load();
    const t = setInterval(load, 10 * 60 * 1000);
    return () => { live = false; clearInterval(t); };
  }, []);
  const lines = data?.lines || [], cards = data?.cards || [];
  if (!lines.length && !cards.length) return null;
  return (
    <div role="alert" data-sheet-unit-alarm
      className="mb-4 rounded-xl border-2 border-red-700 bg-red-50 px-4 py-3 text-sm text-red-900">
      <div className="font-black uppercase tracking-tight text-red-700">
        Unit mismatch — {lines.length + cards.length} job{lines.length + cards.length === 1 ? '' : 's'} would issue the wrong board
      </div>
      <div className="mt-0.5 text-xs font-semibold">Re-lock these plans before anything is cut. The job card, finalise and the store issue refuse them until then.</div>
      <ul className="mt-2 space-y-1 text-xs">
        {cards.map(c => <li key={`c${c.job_card_id}`}><b>{c.jc_number}</b> — {c.message}</li>)}
        {lines.map(l => (
          <li key={`l${l.line_id}`}><b>{l.code}</b> (line {l.line_id}{l.jc_number ? ` · ${l.jc_number}` : ''}, PO {l.po}) — {l.why}</li>
        ))}
      </ul>
    </div>
  );
}
