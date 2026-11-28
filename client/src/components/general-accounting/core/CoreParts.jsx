// The small pieces the Core slice's screens share (Setup › Numbering, Year-end, Features; Reports › Consolidated): one read hook that also
// listens to the Core's own tables, an amount cell, a step heading and the one line a screen says when a read failed.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../../api.js';
import useRealtimeRefresh from '../../../lib/useRealtimeRefresh.js';
import { newestAnswerGate } from '../../../lib/newestAnswer.js';
import { GA_EXT_TABLES, GA_TABLES } from '../../../lib/general-accounting/tables.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';

// The Core's own tables (its migration, 20261120139000_ga_core.sql), until integration adds them to GA_EXT_TABLES.
export const GA_CORE_TABLES = Object.freeze(['ga_number_series', 'ga_consolidation_adjustments', 'ga_consolidation_adjustment_lines']);
const LISTEN = Object.freeze([...new Set([...GA_TABLES, ...GA_EXT_TABLES, ...GA_CORE_TABLES])]);

// One read: { data, failed, reload }. `data` is the answer for THIS url (an answer that came for another year or period is never handed
// back), `failed` whether the newest request for it failed. It asks again when the url changes, when `version` moves, and when another
// login changes a General Accounting table. Overlapping requests: the newest answer wins.
export function useCoreRead(url, version = 0) {
  const [answer, setAnswer] = useState({ url: null, data: null });
  const [failedUrl, setFailedUrl] = useState(null);
  const gate = useRef(null);
  if (!gate.current) gate.current = newestAnswerGate();
  const load = useCallback(async () => {
    if (!url) return;
    const seq = gate.current.begin();
    try {
      const data = await api.get(url);
      if (!gate.current.accept(seq)) return;
      setAnswer({ url, data });
      setFailedUrl(f => (f === url ? null : f));
    } catch {
      setFailedUrl(url);
    }
  }, [url]);
  useEffect(() => { load(); }, [load, version]);
  useRealtimeRefresh(load, LISTEN, { enabled: Boolean(url) });
  return { data: answer.url === url ? answer.data : null, failed: failedUrl === url, reload: load };
}

// An amount, the ledger's way: tabular figures, right-aligned by the column; `drcr` shows Dr/Cr instead of a sign; nil is a dash unless
// `zero` asks for ₹0.00.
export function Amount({ paise, drcr = false, zero = false, strong = false }) {
  if (paise == null) return <span className="text-[#C7C7CC]">—</span>;
  if (paise === 0 && !zero) return <span className="text-[#C7C7CC]">—</span>;
  return <span className={`whitespace-nowrap tabular-nums ${strong ? 'font-bold' : ''} ${paise < 0 && !drcr ? 'text-red-700' : 'text-[#1D1D1F]'}`}>{gaFormatINR(paise, { drcr })}</span>;
}

// A numbered step of a screen that is a short checklist of jobs (the year-end).
export function Step({ n, title, hint, children, actions }) {
  return (
    <section className="ci-form-panel" aria-label={title}>
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#E1EFFF] text-xs font-bold text-[#0064D2]">{n}</span>
          <div className="min-w-0">
            <h3 className="text-base font-bold tracking-[-0.01em] text-[#1D1D1F]">{title}</h3>
            {hint && <p className="mt-0.5 max-w-3xl text-xs text-[#6E6E73]">{hint}</p>}
          </div>
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

// A quiet skeleton while a screen's first answer comes.
export function Skeletons({ rows = 6 }) {
  return (
    <div className="space-y-2" aria-hidden>
      {Array.from({ length: rows }, (_, i) => <div key={i} className="h-9 animate-pulse rounded-xl bg-[#1D1D1F]/[0.04]" />)}
    </div>
  );
}
