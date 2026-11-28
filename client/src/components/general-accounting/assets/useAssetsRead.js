// One read of the fixed-asset screens, the way useReport reads a report (components/general-accounting/useReport.js), but listening to
// the register's own tables as well as the books' (GA_ASSET_TABLES): a run posted, a journal discarded or a rule reviewed by someone
// else redraws the screen.
//
//   const { data, failed, reload } = useAssetsRead(url, version);
//
// `url` is the GET to make, or null when there is nothing to ask yet. `data` is the answer FOR THAT URL, or null, so figures on screen
// are always the figures of what the screen says it shows; `failed` is true when the newest request for it failed (`data` may still be
// the last answer, which the screen then says is old). `reload()` asks again and answers with a promise.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../../api.js';
import useRealtimeRefresh from '../../../lib/useRealtimeRefresh.js';
import { newestAnswerGate } from '../../../lib/newestAnswer.js';
import { GA_ASSET_TABLES } from '../../../lib/general-accounting/assets.js';
import { gaReportShown } from '../../../lib/general-accounting/reports.js';

export default function useAssetsRead(url, version = 0) {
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
  useRealtimeRefresh(load, GA_ASSET_TABLES, { enabled: Boolean(url) });

  return { ...gaReportShown({ answer, failedUrl }, url), reload: load };
}
