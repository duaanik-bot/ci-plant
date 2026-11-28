// The small pieces every fixed-asset screen shares (S10): money cells, a journal's status, department names, the policy line, the
// export that puts itself on record, and the reads of the book's categories and dimensions.
import { useEffect, useMemo, useState } from 'react';
import { Info } from 'lucide-react';
import { api } from '../../../api.js';
import { GA_BOOK_POLICY_NOTE, GA_ENTRY_STATUS_LABELS, gaAssetMoney } from '../../../lib/general-accounting/assets.js';
import { gaExportProps } from '../../../lib/general-accounting/reports.js';
import { gaToPaiseTyped } from '../../../lib/general-accounting/money.js';
import useAssetsRead from './useAssetsRead.js';

// An amount, right-aligned in tabular figures; nil is a quiet dash when `blankNil`.
export function Money({ paise, blankNil = false, className = '' }) {
  if (blankNil && (paise === 0 || paise == null)) return <span className="text-slate-300">—</span>;
  return <span className={`tabular-nums ${paise < 0 ? 'text-red-600' : ''} ${className}`}>{gaAssetMoney(paise)}</span>;
}

const ENTRY_TONES = {
  draft: 'bg-slate-100 text-slate-700', waiting: 'bg-amber-50 text-amber-700', posted: 'bg-emerald-50 text-emerald-700',
  reversed: 'bg-red-50 text-red-700', discarded: 'bg-gray-100 text-gray-500',
};

// A run's or a disposal's journal, as its status chip.
export function EntryStatus({ status }) {
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ring-inset ring-[#1D1D1F]/[0.06] ${ENTRY_TONES[status] ?? 'bg-gray-100 text-gray-600'}`}>
      <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-current opacity-70" />
      {GA_ENTRY_STATUS_LABELS[status] ?? status}
    </span>
  );
}

const ASSET_TONES = { in_use: 'bg-emerald-50 text-emerald-700', not_in_use: 'bg-slate-100 text-slate-600', disposing: 'bg-amber-50 text-amber-700', disposed: 'bg-gray-100 text-gray-500' };
const ASSET_WORDS = { in_use: 'In use', not_in_use: 'Not in use yet', disposing: 'Disposal on its way', disposed: 'Disposed of' };
export function AssetStatus({ status }) {
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ring-inset ring-[#1D1D1F]/[0.06] ${ASSET_TONES[status] ?? ''}`}>
      <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-current opacity-70" />
      {ASSET_WORDS[status] ?? status}
    </span>
  );
}
export const gaAssetStatusWord = status => ASSET_WORDS[status] ?? status;

// A link-looking button: a name, a number or an amount that opens its record.
export function LinkButton({ onClick, children, title, className = '' }) {
  return (
    <button type="button" onClick={e => { e.stopPropagation(); onClick?.(); }} title={title}
      className={`min-w-0 break-words text-left font-semibold text-[#0064D2] hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0A84FF]/40 ${className}`}>
      {children}
    </button>
  );
}

// The line under every figure of the book policy.
export function PolicyNote({ className = '' }) {
  return (
    <p className={`flex items-start gap-1.5 text-xs text-[#6E6E73] ${className}`}>
      <Info size={13} className="mt-0.5 shrink-0 text-[#0A84FF]" />
      <span>{GA_BOOK_POLICY_NOTE}</span>
    </p>
  );
}

// A quiet panel of warnings (never refusals).
export function Warnings({ items, title = 'To look at' }) {
  const list = (items ?? []).map(w => (typeof w === 'string' ? w : w?.message)).filter(Boolean);
  if (!list.length) return null;
  return (
    <div className="mb-3 rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-2.5 text-sm text-amber-800">
      <div className="text-[11px] font-bold uppercase tracking-wide text-amber-700">{title}</div>
      <ul className="mt-1 list-disc space-y-0.5 pl-5">{list.map(w => <li key={w}>{w}</li>)}</ul>
    </div>
  );
}

// The book's dimensions (S1): { dimensions, valueName(id), dimsText(dims) }. Nothing when the book has none.
export function useBookDimensions(bookId) {
  const [dimensions, setDimensions] = useState(null);
  useEffect(() => {
    let live = true;
    api.get(`/general-accounting/books/${bookId}/dimensions`)
      .then(answer => { if (live) setDimensions(answer?.dimensions ?? []); })
      .catch(() => { if (live) setDimensions([]); });
    return () => { live = false; };
  }, [bookId]);
  return useMemo(() => {
    const names = new Map();
    const dims = new Map();
    for (const d of dimensions ?? []) {
      dims.set(String(d.id), d.name);
      for (const v of d.values ?? []) names.set(v.id, v.name);
    }
    const dimsText = value => Object.entries(value ?? {})
      .map(([dimensionId, valueId]) => `${dims.get(String(dimensionId)) ?? 'Dimension'}: ${names.get(valueId) ?? `#${valueId}`}`).join(' · ');
    return { dimensions, valueName: id => names.get(id) ?? null, dimsText };
  }, [dimensions]);
}

// The book's asset categories, read once per book and on every change of the register.
export function useAssetCategories(bookId, version = 0) {
  const { data, failed, reload } = useAssetsRead(`/general-accounting/assets/categories?book=${bookId}`, version);
  return { categories: data?.categories ?? null, failed, reload };
}

// The export props for a DataTable of these reports: offered only to a grant that may export (gaExportProps), and each file made is
// put on the book's record first (POST /general-accounting/assets/exports/audit). A refusal there stops the file.
export function gaAssetExport(book, report, { name, subtitle, meta, summary, columns } = {}) {
  const props = gaExportProps(book, { name, subtitle, meta, summary, columns });
  if (!props.exportName) return props;
  return {
    ...props,
    exportGate: async (kind, spec) => {
      const rows = spec?.sections?.length ? spec.sections.reduce((n, s) => n + (s.rows || []).length, 0) : (spec?.rows || []).length;
      await api.post('/general-accounting/assets/exports/audit', { book_id: book.id, report, format: kind, rows });
      return spec;
    },
  };
}

// A form's typed rupees as paise: null for nothing typed, NaN for what cannot be read (money.js gaToPaiseTyped: digits, commas the
// Western or the Indian way, two decimals at most; a comma anywhere else is refused, never dropped).
export function gaTypedPaise(text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  try { return gaToPaiseTyped(t); } catch { return NaN; }
}
export const gaPaiseText = paise => (Number.isFinite(paise) ? `${Math.floor(paise / 100)}.${String(paise % 100).padStart(2, '0')}` : '');

// ── Forms: Tally's keys ──────────────────────────────────────────────────────────────────────────────────────────────
// Enter walks to the next field (Shift+Enter back), Ctrl+A accepts from anywhere, Esc closes, and asks first while something typed
// would be lost. `fields` is a ref to the form's box: its fields are the elements marked data-ga-field, in order.
export function gaWalkKey(e, box) {
  if (e.key !== 'Enter' || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || e.nativeEvent?.isComposing) return;
  const el = e.target;
  if (!el || el.tagName === 'TEXTAREA' || el.tagName === 'BUTTON') return;
  const fields = [...(box?.querySelectorAll('[data-ga-field]') ?? [])].filter(f => !f.disabled && f.offsetParent !== null);
  const at = fields.indexOf(el);
  if (at < 0) return;
  e.preventDefault();
  const next = fields[at + (e.shiftKey ? -1 : 1)];
  if (next) next.focus();
}
