// The pieces every Banking screen shares (design 2026-11-20 §8.5; master design §3, §8): reading what a screen shows (useBankRead, which
// refreshes itself when another login changes a General Accounting table), the book's accounts (useBankAccounts) and the picker for
// them, the links between records (a voucher number opens the voucher, a party's name its drawer: BankLinks), figures and days the
// way the books write them, an amount box that takes rupees as a person types them, a form's keys (Enter walks the fields, Ctrl+A
// accepts, Esc quits, F2 goes to the date), warnings, and the "Not connected" panel.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, PlugZap } from 'lucide-react';
import { api } from '../../../api.js';
import { Field, Input, Select } from '../../ui.jsx';
import useRealtimeRefresh from '../../../lib/useRealtimeRefresh.js';
import { newestAnswerGate } from '../../../lib/newestAnswer.js';
import { GA_EXT_TABLES, GA_TABLES } from '../../../lib/general-accounting/tables.js';
import { gaFormatINR, gaToPaiseTyped } from '../../../lib/general-accounting/money.js';
import { gaDateText } from '../../../lib/general-accounting/voucher.js';
import { gaAccountLabel, gaKindLabel } from '../../../lib/general-accounting/banking.js';

// The tables a Banking screen listens to: the core's, the Foundation's and this slice's own.
export const GA_BANK_TABLES = Object.freeze([...GA_TABLES, ...GA_EXT_TABLES, 'ga_bank_clearances', 'ga_cheque_books', 'ga_deposit_slips', 'ga_cheques',
  'ga_bank_beneficiaries', 'ga_payment_batches', 'ga_payment_batch_items', 'ga_cash_counts']);

// One read for a screen: { data, failed, reload }. `url` null asks nothing. An answer is shown only for the url it answered, an older answer
// never lands over a newer one, and a failed refresh leaves the last answer on screen (`failed` says so).
export function useBankRead(url) {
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
  useEffect(() => { load(); }, [load]);
  useRealtimeRefresh(load, GA_BANK_TABLES, { enabled: Boolean(url) });
  return { data: url && answer.url === url ? answer.data : null, failed: Boolean(url) && failedUrl === url, reload: load };
}

// The book's accounts (GET /general-accounting/banking/accounts) with their balances as on `asOn` (the session's current date, F2):
// { accounts, unregistered, bank_feed } or null while they load.
export function useBankAccounts(book, asOn = null) {
  const { data, failed, reload } = useBankRead(`/general-accounting/banking/accounts?book=${book.id}${asOn ? `&as_on=${asOn}` : ''}`);
  return { list: data, accounts: data?.accounts ?? null, failed, reload };
}

// The account picker: the book's accounts (switched-off ones only when one is the current value), optionally of some kinds only.
export function AccountSelect({ accounts, value, onChange, kinds = null, placeholder = 'Choose an account…', disabled = false, label = null, className = '' }) {
  const options = useMemo(() => (accounts ?? [])
    .filter(a => (!kinds || kinds.includes(a.kind)) && (a.active || a.id === value))
    .map(a => ({ value: a.id, label: gaAccountLabel(a), search: `${a.ledger_name} ${a.bank_name ?? ''} ${a.holder ?? ''} ${a.account_last4 ?? ''}`, kind: gaKindLabel(a.kind) })), [accounts, kinds, value]);
  const select = (
    <Select options={options} value={value ?? ''} disabled={disabled || accounts == null}
      placeholder={accounts == null ? 'Loading accounts…' : placeholder}
      onChange={e => onChange(e.target.value === '' ? null : Number(e.target.value))}
      renderOption={item => (
        <span className="flex min-w-0 items-baseline justify-between gap-3">
          <span className="min-w-0 truncate font-medium">{item.label}</span>
          <span className="shrink-0 text-[11px] font-normal text-slate-400">{item.kind}</span>
        </span>
      )} />
  );
  return label ? <Field label={label} className={className}>{select}</Field> : select;
}

// ── Links between records (master design §8.8) ─────────────────────────────────────────────────────────────────────

const LinksCtx = createContext({ openVoucher: () => {}, openParty: () => {} });
export const BankLinks = LinksCtx.Provider;
export const useBankLinks = () => useContext(LinksCtx);
const linkCls = 'max-w-full truncate rounded text-left font-semibold text-[#0064D2] underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0A84FF]/40';

// A voucher's number (or what it is while it has none), opening the voucher over the page.
export function VoucherLink({ id, number, status, className = '' }) {
  const { openVoucher } = useBankLinks();
  if (id == null) return <span className={className}>{number || '—'}</span>;
  const text = number || (status === 'submitted' ? 'Waiting approval' : status === 'discarded' ? 'Discarded' : 'Draft');
  return (
    <button type="button" className={`${linkCls} whitespace-nowrap ${className}`} title="Open the voucher"
      onClick={e => { e.stopPropagation(); openVoucher(id); }}>{text}</button>
  );
}

// A party's name, opening its drawer (balance, open bills, ageing, recent entries).
export function PartyLink({ id, name, className = '' }) {
  const { openParty } = useBankLinks();
  if (id == null) return <span className={className}>{name || '—'}</span>;
  return (
    <button type="button" className={`${linkCls} ${className}`} title={`Open ${name}`}
      onClick={e => { e.stopPropagation(); openParty(id); }}>{name || '—'}</button>
  );
}

// A link-styled button: an amount that drills to what is behind it.
export function DrillLink({ onClick, children, title, className = '' }) {
  return <button type="button" title={title} className={`${linkCls} tabular-nums ${className}`} onClick={e => { e.stopPropagation(); onClick(); }}>{children}</button>;
}

// ── Figures and days ───────────────────────────────────────────────────────────────────────────────────────────────

export function Money({ paise, drcr = false, blankZero = false, className = '' }) {
  if (blankZero && !paise) return <span className={className} />;
  return <span className={`whitespace-nowrap tabular-nums ${className}`}>{gaFormatINR(paise, { drcr })}</span>;
}
export function Day({ day, className = '' }) {
  return <span className={`whitespace-nowrap ${className}`}>{gaDateText(day)}</span>;
}

// An amount box: rupees as a person types them (1,20,000 or 120000.50), handed on as whole paise, or null while blank or unreadable;
// the sentence for what cannot be read is shown under it.
export function AmountField({ label, value, onChange, required, hint, autoFocus, className = '', disabled = false }) {
  const [text, setText] = useState(value == null ? '' : (value / 100).toFixed(2));
  const [problem, setProblem] = useState('');
  useEffect(() => {
    setText(prev => {
      let shown = null;
      try { shown = prev.trim() === '' ? null : gaToPaiseTyped(prev); } catch { shown = undefined; }
      return shown === value ? prev : (value == null ? '' : (value / 100).toFixed(2));
    });
  }, [value]);
  return (
    <Field label={label} required={required} hint={problem || hint} className={className}>
      <Input inputMode="decimal" value={text} autoFocus={autoFocus} disabled={disabled} className="text-right tabular-nums"
        onChange={e => {
          const next = e.target.value;
          setText(next);
          if (next.trim() === '') { setProblem(''); onChange(null); return; }
          try { onChange(gaToPaiseTyped(next)); setProblem(''); } catch (err) { setProblem(err.message); onChange(null); }
        }} />
    </Field>
  );
}

// ── A form's keys (master design §5, §8.4) ─────────────────────────────────────────────────────────────────────────

// Enter walks a form's fields, the way Tally's forms move (a text area takes its Enter, and a button its own press). The handler goes
// on the form's container: <div onKeyDown={gaEnterWalks}>.
export function gaEnterWalks(e) {
  if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.defaultPrevented) return;
  const t = e.target;
  if (!t || t.tagName === 'TEXTAREA' || t.tagName === 'BUTTON' || t.getAttribute?.('role') === 'combobox' && t.getAttribute('aria-expanded') === 'true') return;
  if (t.tagName !== 'INPUT' && t.tagName !== 'SELECT') return;
  const box = e.currentTarget;
  const fields = [...box.querySelectorAll('input:not([type=hidden]):not([disabled]), select:not([disabled]), textarea:not([disabled])')]
    .filter(el => el.offsetParent !== null);
  const at = fields.indexOf(t);
  if (at < 0) return;
  e.preventDefault();
  const next = fields[at + 1];
  if (next) next.focus(); else box.querySelector('[data-accept]')?.focus();
}

// The keys of a form in a dialog: Ctrl+A accepts (typing or not), Esc quits, F2 goes to its date box (the input marked data-ga-date inside
// the form's box, `boxRef`). Bind them with useGaHotkeys in the form's own scope; the dialog's KeyBar draws them.
export function gaFormBindings({ accept, quit, boxRef = null, acceptLabel = 'Accept', canAccept = () => true }) {
  return [
    { key: 'Ctrl+A', label: acceptLabel, run: accept, inInputs: true, bar: true, when: canAccept },
    { key: 'Esc', label: 'Quit', run: quit, inInputs: true, bar: true },
    ...(boxRef ? [{ key: 'F2', label: 'Date', run: () => boxRef.current?.querySelector('[data-ga-date]')?.focus(), inInputs: true, bar: true }] : []),
  ];
}

// ── Notes ──────────────────────────────────────────────────────────────────────────────────────────────────────────

// The warnings an answer brought (never refusals: the write went through).
export function Warnings({ list, className = '' }) {
  const items = (list ?? []).filter(w => w && w.message);
  if (!items.length) return null;
  return (
    <ul className={`space-y-1 rounded-xl border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs font-medium text-amber-800 ${className}`}>
      {items.map((w, i) => <li key={i} className="flex gap-1.5"><AlertTriangle size={13} className="mt-px shrink-0" />{w.message}</li>)}
    </ul>
  );
}

// A connection this build does not have (master design §2, §11): what it would need, and the local way that works today.
export function NotConnected({ title, needs, local, className = '' }) {
  return (
    <div className={`rounded-2xl border border-dashed border-slate-300 bg-white/60 p-4 ${className}`}>
      <div className="flex items-center gap-2 text-sm font-bold text-[#1D1D1F]"><PlugZap size={16} className="text-slate-400" />{title}
        <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-500">Not connected</span></div>
      <p className="mt-1.5 text-xs text-[#6E6E73]">{needs}</p>
      {local && <p className="mt-1 text-xs font-medium text-[#1D1D1F]">{local}</p>}
    </div>
  );
}

// A tone chip, for a match's confidence and a cheque's state.
const TONES = {
  green: 'bg-emerald-50 text-emerald-700', blue: 'bg-blue-50 text-blue-700', amber: 'bg-amber-50 text-amber-700',
  red: 'bg-red-50 text-red-700', grey: 'bg-slate-100 text-slate-600',
};
export function Chip({ tone = 'grey', children, title }) {
  return <span title={title} className={`inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold ${TONES[tone] ?? TONES.grey}`}>{children}</span>;
}
export const CONFIDENCE_TONE = { exact: 'green', likely: 'blue', possible: 'amber' };
export const CHEQUE_TONE = { pending: 'amber', issued: 'blue', received: 'blue', deposited: 'blue', cleared: 'green', cancelled: 'grey', bounced: 'red', stale: 'red' };

// The line above a list that did not come.
export function ReadNotice({ failed, shown, what, onRetry }) {
  if (!failed) return null;
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-sm font-medium text-red-700">
      <AlertTriangle size={15} className="shrink-0" />
      <span>Couldn't load {what}{shown ? ' just now — showing what was loaded before' : ''}.</span>
      <button type="button" className="ml-auto text-xs font-semibold underline" onClick={onRetry}>Retry</button>
    </div>
  );
}

// A quiet skeleton while a list loads, so nothing on screen can be taken for an empty account.
export function Skeleton({ rows = 4 }) {
  return (
    <div className="space-y-2 py-2" aria-busy="true">
      {Array.from({ length: rows }, (_, i) => <div key={i} className="h-9 animate-pulse rounded-xl bg-slate-100/80" />)}
    </div>
  );
}

// The day a screen opens on, from the session's current date (F2 / Alt+F2: useGaPeriod).
export const gaMonthStart = day => `${day.slice(0, 8)}01`;
