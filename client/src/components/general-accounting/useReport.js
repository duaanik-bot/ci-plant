// One report read, the way every General Accounting report screen asks for it:
//
//   const { data, failed, reload } = useReport(url, version);
//
// `url` is the GET to make, or null when there is nothing to ask yet (no ledger chosen, a period that ends before it starts).
// `data` is the answer FOR THAT URL, or null: an answer that came for another period, ledger or book is never handed back, so the
// figures on screen are always the figures of what the screen says it is showing. `failed` is true when the newest request for
// this url failed; `data` may still be the last answer, which the screen then says is old (LoadNotice). `reload()` asks again and
// answers with a promise, so a Retry button stays busy until it settles.
//
// It asks again when `version` moves (the Reports page bumps it after a voucher is changed from the detail) and when another login
// changes a General Accounting table (useRealtimeRefresh(load, GA_TABLES)). Overlapping requests are settled by newestAnswerGate: an
// older answer never lands over a newer one, and a failure is not an answer, so it never pushes a good one aside.
//
// `patch(fn)` puts a change the screen made itself on the screen without asking again (Migration › Items' saved choice, final review
// M8): `fn(data)` answers the new data. It takes its turn in the gate as an answer does, so a read begun before it never lands over it.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api.js';
import useRealtimeRefresh from '../../lib/useRealtimeRefresh.js';
import { newestAnswerGate } from '../../lib/newestAnswer.js';
import { GA_TABLES } from '../../lib/general-accounting/tables.js';
import { gaReportShown } from '../../lib/general-accounting/reports.js';

export default function useReport(url, version = 0) {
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
      // The server's own sentence, when there is one, has reached the toast (api.js); the line above the table says it on the page.
      if (seq === latest.current) setFailedUrl(url);
      return;
    }
    if (!gate.current.accept(seq)) return;
    setAnswer({ url, data });
    // Only this request's own failure is cleared: a newer request for something else may have failed meanwhile, and must stay failed.
    setFailedUrl(failed => (failed === url ? null : failed));
  }, [url]);

  useEffect(() => { load(); }, [load, version]);
  useRealtimeRefresh(load, GA_TABLES, { enabled: Boolean(url) });

  const shown = useRef(answer);
  shown.current = answer;
  const patch = useCallback(fn => {
    if (shown.current.url !== url || shown.current.data == null) return;     // nothing of this url's on the screen to change
    gate.current.accept(gate.current.begin());
    setAnswer(a => (a.url === url && a.data != null ? { url, data: fn(a.data) } : a));
  }, [url]);

  return { ...gaReportShown({ answer, failedUrl }, url), reload: load, patch };
}
