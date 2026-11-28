// Compliance › Tax codes › HSN/SAC — the code field that knows GSTN's list (design docs/superpowers/specs/2026-11-21-ga-gateway-ledgers-hsn-incometax-design.md
// §D, plan Task 3). The owner's words: "whenever we type in the code of a particular product, its narration shows".
//
//   <HsnLookup bookId value onChange onPick label hint required disabled autoFocus canCheck />
//
// The code input; under it, 250 ms after the typing stops (GA_HSN_LOOKUP_DELAY_MS): the code's official description as GSTN writes it — or,
// for a code not in the list, "Not in GSTN's HSN/SAC list — check the code" in amber, a warning and never a refusal — its 2-, 4- and 6-digit
// headings, the codes under it as rows to pick, the codes whose description holds every word typed, and "Verify on the GST portal ↗", which
// opens the portal's own search in a new tab and sends it nothing. onChange(text) as the person types; onPick({ code, description, kind })
// when a row is picked, and when the code typed is found exactly (the dialog decides what that fills: hsn.js gaHsnPickedText). While no file
// of GSTN's has been applied it says so, and, to a login that may load one (canCheck), where.
//
//   <HsnOfficial bookId code />     the same official text and headings for one code, read-only: the HSN/SAC drawer's.
//
// GET /general-accounting/hsn-directory?book=&q= (ga-hsn-directory.js gaHsnLookup). A new list applied by any login is heard through
// ga_hsn_directory_loads (GA_HSN_TABLES) and asked again. The list is GSTN's, and the source is said under it; rates are the book's own rules.
import { useEffect, useRef, useState } from 'react';
import { api } from '../../../api.js';
import { Field, Input } from '../../ui.jsx';
import useRealtimeRefresh from '../../../lib/useRealtimeRefresh.js';
import {
  GA_HSN_LOOKUP_DELAY_MS, GA_HSN_PORTAL_SEARCH, GA_HSN_TABLES, gaHsnKindLabel, gaHsnQuery, gaHsnSourceText,
} from '../../../lib/general-accounting/hsn.js';

// What the list answers for the text as it is now: { q, data } (or { q, failed }), or null while there is nothing to ask or the answer for
// this text has not come. An answer for an older text is dropped.
function useHsnAnswer(bookId, text) {
  const [state, setState] = useState({ q: null, data: null, failed: false });
  const [asks, setAsks] = useState(0);
  const latest = useRef('');
  const q = typeof text === 'string' ? text.trim() : '';
  const askable = bookId != null && gaHsnQuery(q) != null;
  useEffect(() => {
    latest.current = q;
    if (!askable) return undefined;
    const timer = setTimeout(async () => {
      try {
        const data = await api.get(`/general-accounting/hsn-directory?book=${bookId}&q=${encodeURIComponent(q)}`);
        if (latest.current === q) setState({ q, data, failed: false });
      } catch {
        if (latest.current === q) setState({ q, data: null, failed: true });
      }
    }, GA_HSN_LOOKUP_DELAY_MS);
    return () => clearTimeout(timer);
  }, [bookId, q, askable, asks]);
  useRealtimeRefresh(() => setAsks(n => n + 1), GA_HSN_TABLES, { enabled: askable });
  return askable && state.q === q ? state : null;
}

function HsnRow({ entry, onPick }) {
  const body = (
    <>
      <span className="w-[4.5rem] shrink-0 font-mono text-xs font-semibold text-[#1D1D1F]">{entry.code}</span>
      <span className={`min-w-0 flex-1 text-xs leading-snug ${entry.active ? 'text-slate-600' : 'text-slate-400'}`}>{entry.description}</span>
      {!entry.active && <span className="shrink-0 rounded-full bg-slate-100 px-1.5 text-[10px] font-semibold text-slate-500">Inactive</span>}
    </>
  );
  if (!onPick) return <div className="flex items-start gap-2 px-2 py-1">{body}</div>;
  return (
    <button type="button" onClick={() => onPick(entry)} title={`Use ${entry.code}`}
      className="flex w-full items-start gap-2 rounded-lg px-2 py-1 text-left transition-colors hover:bg-sky-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0A84FF]/40">
      {body}
    </button>
  );
}

function HsnList({ title, rows, onPick, more }) {
  if (!rows.length) return null;
  return (
    <div>
      <p className="px-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">{title}</p>
      <div className="max-h-48 overflow-y-auto">{rows.map(r => <HsnRow key={r.code} entry={r} onPick={onPick} />)}</div>
      {more && <p className="px-2 pt-1 text-[11px] text-slate-400">{more}</p>}
    </div>
  );
}

// The answer, drawn: the official text (or the warning), the headings, the codes under it or the words' matches, and the source.
function HsnAnswer({ answer, onPick, canCheck, brief = false }) {
  if (!answer) return null;
  if (answer.failed) return <p className="text-xs text-slate-500">GSTN's HSN/SAC list could not be read just now.</p>;
  const { data } = answer;
  if (!data.file) {
    return (
      <p className="rounded-xl border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-amber-900">
        GSTN's HSN/SAC list is not loaded yet.
        {canCheck ? ' Load it with Check for a new list, at the head of Compliance › Tax codes › HSN/SAC.' : ' Someone with the compliance right loads it.'}
      </p>
    );
  }
  const code = data.query?.code ?? null;
  const exact = data.exact;
  return (
    <div className="space-y-2 rounded-xl border border-[#1D1D1F]/[0.07] bg-white/70 p-2">
      {code && exact && (
        <div className="px-2">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            GSTN's description · <span className="font-mono normal-case">{exact.code}</span> · {gaHsnKindLabel(exact.kind)}
          </p>
          <p className="text-sm font-medium leading-snug text-[#1D1D1F]">{exact.description}</p>
          {!exact.active && <p className="text-xs text-slate-500">No longer in GSTN's current list (kept, marked inactive).</p>}
        </div>
      )}
      {code && !exact && (
        <p className="rounded-lg border border-amber-200 bg-amber-50/80 px-2 py-1.5 text-xs font-medium text-amber-900">
          Not in GSTN's HSN/SAC list — check the code
        </p>
      )}
      <HsnList title="Headings" rows={data.headings} />
      {!brief && <HsnList title={`Codes under ${code}`} rows={data.under} onPick={onPick} more={data.more?.under ? 'More codes start with these digits: type more of them.' : null} />}
      {!brief && data.query?.words && (data.matches.length
        ? <HsnList title="Codes whose description holds every word" rows={data.matches} onPick={onPick} more={data.more?.matches ? 'More codes match: add a word.' : null} />
        : <p className="px-2 text-xs text-slate-500">No code's description holds all of those words.</p>)}
      <p className="flex flex-wrap items-center gap-x-2 px-2 text-[11px] text-slate-400">
        <span>{gaHsnSourceText(data.file)}</span>
        <a href={GA_HSN_PORTAL_SEARCH} target="_blank" rel="noopener noreferrer" className="font-medium text-brand-600 hover:underline">Verify on the GST portal ↗</a>
      </p>
    </div>
  );
}

export default function HsnLookup({ bookId, value, onChange, onPick, label = 'Code', hint, required, disabled, autoFocus, canCheck = false }) {
  const text = typeof value === 'string' ? value : value == null ? '' : String(value);
  const answer = useHsnAnswer(bookId, text);
  const handed = useRef(null);
  const exact = answer?.data?.exact ?? null;
  const typedCode = answer?.data?.query?.code ?? null;
  // The code typed, found exactly: handed to the dialog once, as a pick (what it fills is the dialog's rule).
  useEffect(() => {
    if (disabled || !exact || exact.code !== typedCode) return;
    const key = `${exact.code}|${exact.description}`;
    if (handed.current === key) return;
    handed.current = key;
    onPick?.({ code: exact.code, description: exact.description, kind: exact.kind });
  }, [disabled, exact, typedCode, onPick]);
  const pick = entry => {
    handed.current = `${entry.code}|${entry.description}`;
    onPick?.({ code: entry.code, description: entry.description, kind: entry.kind });
  };
  return (
    <div className="space-y-2">
      <Field label={label} required={required} hint={hint}>
        <Input autoFocus={autoFocus} value={text} onChange={e => onChange?.(e.target.value)} disabled={disabled} autoComplete="off" spellCheck={false} />
      </Field>
      <HsnAnswer answer={answer} onPick={disabled ? null : pick} canCheck={canCheck} />
    </div>
  );
}

// One code's official text and headings, read-only (the drawer of a code of the book's own list).
export function HsnOfficial({ bookId, code }) {
  const answer = useHsnAnswer(bookId, code);
  return <HsnAnswer answer={answer} onPick={null} canCheck={false} brief />;
}
