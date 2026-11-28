// One read for a Planning screen, the way useReport reads a report (newest answer for the very URL, a failure said and never drawn as
// an empty list, `reload()` answering a promise), but listening to every General Accounting table: the core's (GA_TABLES), the
// Foundation's (GA_EXT_TABLES: dimensions, budgets, recurring entries live there) and this slice's own ga_auto_reversals, so a budget
// another login approves or a run another login makes shows here without a reload.
//
//   const { data, failed, reload } = usePlanningRead(url);     // url null: nothing to ask yet
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../../api.js';
import useRealtimeRefresh from '../../../lib/useRealtimeRefresh.js';
import { newestAnswerGate } from '../../../lib/newestAnswer.js';
import { GA_EXT_TABLES, GA_TABLES } from '../../../lib/general-accounting/tables.js';
import { gaReportShown } from '../../../lib/general-accounting/reports.js';

// ga_auto_reversals is the Planning slice's own table (20261120131000_ga_planning.sql), not yet in GA_EXT_TABLES (integration adds it).
export const GA_PLANNING_TABLES = Object.freeze([...GA_TABLES, ...GA_EXT_TABLES, 'ga_auto_reversals']);

export default function usePlanningRead(url, version = 0) {
  const [answer, setAnswer] = useState({ url: null, data: null });
  const [failedUrl, setFailedUrl] = useState(null);
  const gate = useRef(null);
  const latest = useRef(0);
  if (!gate.current) gate.current = newestAnswerGate();

  const load = useCallback(async () => {
    if (!url) return;
    const seq = gate.current.begin();
    latest.current = seq;
    let data;
    try {
      data = await api.get(url);
    } catch {
      if (seq === latest.current) setFailedUrl(url);
      return;
    }
    if (!gate.current.accept(seq)) return;
    setAnswer({ url, data });
    setFailedUrl(failed => (failed === url ? null : failed));
  }, [url]);

  useEffect(() => { load(); }, [load, version]);
  useRealtimeRefresh(load, GA_PLANNING_TABLES, { enabled: Boolean(url) });

  return { ...gaReportShown({ answer, failedUrl }, url), reload: load };
}
