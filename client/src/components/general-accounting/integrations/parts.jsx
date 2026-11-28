// The Integrations page's shared pieces (design 2026-11-20 §8.4; master §8): the page's context (the book, what this login may do, the
// voucher drawer, a refresh), a read that follows the integration tables live, the state chips, a link to an ERP screen and to a voucher,
// and the reason dialog that every exception action asks with. Client code: no Object.hasOwn.
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, Field, Input, Textarea } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import useRealtimeRefresh from '../../../lib/useRealtimeRefresh.js';
import { newestAnswerGate } from '../../../lib/newestAnswer.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { GA_INT_TABLES, GA_INT_TONE, gaIntChip, gaIntIsAppPath } from '../../../lib/general-accounting/integrations.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { useGaShell } from '../shell/context.js';

export const IntContext = createContext(null);
export const useInt = () => useContext(IntContext) || {};

// One read of the page's, kept to the newest answer and asked again when `version` moves or another login changes an integration table.
// { data, failed, reload }; `url` null asks nothing.
export function useIntData(url, version = 0) {
  const [state, setState] = useState({ url: null, data: null, failed: false });
  const gate = useRef(null);
  if (!gate.current) gate.current = newestAnswerGate();
  const load = useCallback(async () => {
    if (!url) return;
    const seq = gate.current.begin();
    try {
      const data = await api.get(url);
      if (gate.current.accept(seq)) setState({ url, data, failed: false });
    } catch {
      setState(s => ({ ...s, failed: true }));
    }
  }, [url]);
  useEffect(() => { load(); }, [load, version]);
  useRealtimeRefresh(load, GA_INT_TABLES, { enabled: Boolean(url) });
  return { data: state.url === url ? state.data : null, failed: state.failed, reload: load };
}

// A chip of one of the lib's maps (GA_INT_STATE, GA_INT_OUTCOME, GA_INT_LINK).
export function Chip({ map, k, title }) {
  const c = gaIntChip(map, k);
  return (
    <span title={title ?? c.says} className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ring-inset ring-[#1D1D1F]/[0.06] ${GA_INT_TONE[c.tone] ?? GA_INT_TONE.slate}`}>
      <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-current opacity-70" />{c.label}
    </span>
  );
}

export const Money = ({ paise, className = '' }) => <span className={`tabular-nums ${className}`}>{gaFormatINR(paise)}</span>;

// An ERP document's number that opens its ERP screen through the shell (access is checked there; Esc comes back).
export function DocLink({ url, children, className = '' }) {
  const shell = useGaShell();
  if (!gaIntIsAppPath(url)) return <span className={className}>{children}</span>;
  return (
    <button type="button" onClick={e => { e.stopPropagation(); shell.open(url); }} title="Open it in its ERP module"
      className={`inline-flex items-center gap-0.5 font-semibold text-brand-600 hover:underline ${className}`}>
      {children}<ArrowUpRight size={12} aria-hidden />
    </button>
  );
}

// A voucher's number (or its state while it has none) that opens the voucher drawer.
export function VoucherLink({ voucher }) {
  const { openVoucher } = useInt();
  if (!voucher) return <span className="text-[#86868B]">—</span>;
  const text = voucher.number ?? (voucher.status === 'submitted' ? 'Waiting for approval' : voucher.status === 'draft' ? 'Draft' : `#${voucher.id}`);
  return (
    <button type="button" onClick={e => { e.stopPropagation(); openVoucher?.(voucher.id); }}
      className="font-semibold tabular-nums text-brand-600 hover:underline">{text}</button>
  );
}

// The dialog an exception action asks its reason in (and, for a reversal, the date). Ctrl+A accepts, Esc closes. `onConfirm({ reason,
// date })` answers a promise; the dialog stays busy until it settles and closes when it succeeds.
export function ReasonModal({ open, title, intro, confirmLabel = 'Confirm', danger = false, withDate = false, needReason = true, onClose, onConfirm }) {
  const [reason, setReason] = useState('');
  const [date, setDate] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setReason(''); setDate(''); setBusy(false); } }, [open]);
  const go = async () => {
    if (busy || (needReason && !reason.trim())) return;
    setBusy(true);
    try { await onConfirm({ reason: reason.trim(), date: date || null }); onClose(); } catch { setBusy(false); }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: confirmLabel, run: go, inInputs: true }], { scope: title || 'Dialog', enabled: open });
  return (
    <Modal open={open} onClose={onClose} title={title} footer={(
      <>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button variant={danger ? 'danger' : 'primary'} onClick={go} disabled={busy || (needReason && !reason.trim())}>{confirmLabel} (Ctrl+A)</Button>
      </>
    )}>
      {intro && <p className="mb-3 text-sm text-slate-600">{intro}</p>}
      {needReason && (
        <Field label="Why" required hint="Kept with the document's trail and the audit log.">
          <Textarea autoFocus value={reason} onChange={e => setReason(e.target.value)} maxLength={500} />
        </Field>
      )}
      {withDate && (
        <Field label="Date of the reversal" hint="Leave it empty for today (or the entry's own date, when that is later)." className="mt-3 w-56">
          <Input type="date" value={date} onChange={e => setDate(e.target.value)} />
        </Field>
      )}
    </Modal>
  );
}

// The line above a list whose figures did not come.
export const LoadFailed = ({ what, onRetry }) => (
  <div className="mb-3 flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-medium text-red-700">
    <span>Couldn't load {what}.</span>
    <Button size="sm" variant="secondary" className="ml-auto" onClick={onRetry}>Retry</Button>
  </div>
);

// A quiet panel with a heading.
export function Panel({ title, children, className = '', actions = null }) {
  return (
    <div className={`ci-form-panel ${className}`}>
      {title && <div className="ci-form-panel-title"><span>{title}</span>{actions}</div>}
      {children}
    </div>
  );
}
