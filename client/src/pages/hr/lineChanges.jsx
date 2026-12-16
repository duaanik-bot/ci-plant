// One person sent back out of a submitted or approved month (owner's request 2026-12-16; server hr/line-changes.js):
// the words, the pill, the before → after list, and the MD's Approve / Reject. Used by the line drawer, the payroll
// lists and the notification bell.
import { useState } from 'react';
import { hrApi, inr2, monthLabel } from '../../lib/hr.js';

const FIELDS = {
  ot_hours: ['OT hours'], absent_days: ['Absent days'], paid_leave_days: ['Paid leave days'], hours_worked: ['Hours worked'],
  misc_earning: ['Misc earning', 'money'], misc_deduction: ['Misc deduction', 'money'], bonus: ['Bonus', 'money'],
  bill_amount: ['Bill amount', 'money'], holiday_override: ['Holiday pay', 'money'], paid_separately: ['Paid separately', 'money'],
  advance_given: ['Advance given', 'money'], advance_recovery_override: ['Advance to recover', 'money'],
  loan_recovery_override: ['Loan instalments to recover', 'money'], remarks: ['Remarks'], paid_separately_note: ['Paid separately note'],
  advance_mode: ['The sheet’s advance is'], include: ['In this month’s payroll'],
};
export function changeValue(key, v) {
  if (key === 'include') return v === false ? 'Left out' : 'Included';
  if (key === 'advance_mode') return v === 'extra' ? 'Extra' : 'The month’s total';
  if (v === null || v === undefined || v === '') return 'blank';
  if (FIELDS[key]?.[1] === 'money') return inr2(v);
  return /^-?\d+\.\d+$/.test(String(v)) ? String(Number(v)) : String(v);
}
export const changeRows = c => [
  ...Object.entries(c?.changes || {}).map(([k, x]) => ({ key: k, label: FIELDS[k]?.[0] || k, from: changeValue(k, x?.from), to: changeValue(k, x?.to) })),
  { key: '_pay', label: 'Payable', from: inr2(c?.pay_before?.payable), to: c?.pay_after ? inr2(c.pay_after.payable) : 'Not paid', strong: true },
];
const when = t => (t ? new Date(t).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : '');

// Said on the window after an answer, so the bell and an open payroll list both read again.
export const CHANGED_EVENT = 'ci-hr-line-changes';

export const changeLink = c => `/hr?tab=payroll&month=${c.month}&person=${c.person_id}`;

export function ChangePill({ change }) {
  if (change?.status !== 'open' && change?.status !== 'pending') return null;
  const open = change.status === 'open';
  return (
    <span title={open ? `Sent back by ${change.opened_by_name || 'someone'}: “${change.reason}”` : `Changed by ${change.changed_by_name || 'someone'}: waiting for the MD`}
      className={`inline-flex items-center whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold ${open ? 'bg-amber-100 text-amber-900' : 'bg-violet-100 text-violet-800'}`}>
      {open ? 'Sent back' : 'Waiting for MD'}
    </span>
  );
}

// Field by field: what it was, what it is now.
export function ChangeTable({ change }) {
  return (
    <span className="mt-1.5 block space-y-1">
      {changeRows(change).map(x => (
        <span key={x.key} className={`flex flex-wrap items-baseline gap-x-1.5 text-xs ${x.strong ? 'font-bold text-slate-900' : 'text-slate-700'}`}>
          <span className="min-w-[96px] text-slate-500">{x.label}</span>
          <span className="line-through decoration-slate-400">{x.from}</span>
          <span aria-label="now">→</span>
          <span className="font-bold text-slate-900">{x.to}</span>
        </span>
      ))}
    </span>
  );
}

// Payment never waits for the answer (owner, 2026-12-16), so the person may already be paid at the new figure.
export function PaidNote({ change }) {
  if (change?.payment_status !== 'paid') return null;
  return (
    <p className="mt-1.5 text-xs font-semibold text-sky-800">
      Already paid {inr2(change.paid_amount)}. To reject, mark this person unpaid first.
    </p>
  );
}

// Approve / Reject. onDone(result) after the server has answered; a refusal is said here.
export function DecideButtons({ change, onDone }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const decide = async action => {
    setBusy(true); setError('');
    try {
      const res = await hrApi.decideLineChange(change.id, action);
      window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
      await onDone?.(res);
    }
    catch (e) { setError(e?.message || 'Could not be saved. Try again.'); } finally { setBusy(false); }
  };
  return (
    <div className="mt-2">
      <div className="flex gap-1.5">
        <button type="button" disabled={busy} onClick={() => decide('approve')}
          className="min-h-[32px] flex-1 rounded-lg bg-emerald-600 px-2 py-1 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50">Approve</button>
        <button type="button" disabled={busy} onClick={() => decide('reject')}
          className="min-h-[32px] flex-1 rounded-lg bg-red-600 px-2 py-1 text-xs font-bold text-white hover:bg-red-700 disabled:opacity-50">Reject</button>
      </div>
      {error && <p role="alert" className="mt-1 text-xs font-semibold text-red-700">{error}</p>}
    </div>
  );
}

// The bell's section: what waits for the MD, and the answers to one's own changes.
// `data` is GET /hr/line-changes; nothing is drawn when there is nothing to say.
export function BellChanges({ data, onOpen, onDone }) {
  const pending = data?.pending || [];
  const decided = data?.decided || [];
  if (!pending.length && !decided.length) return null;
  return (
    <div className="border-b border-slate-100 p-3" data-bell-payroll="1">
      <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
        Payroll changes{pending.length > 0 && <span className="ml-1.5 rounded-full bg-amber-100 px-1.5 text-[10px] font-bold text-amber-700">{pending.length} to approve</span>}
      </p>
      {pending.map(c => (
        <div key={c.id} className="mt-1.5 rounded-xl border border-amber-100 bg-amber-50/50 px-2.5 py-2 first:mt-0">
          <button type="button" onClick={() => onOpen(changeLink(c))} className="block w-full text-left">
            <span className="text-xs font-bold text-slate-900">{c.name}</span>
            <span className="text-xs text-slate-500"> · {monthLabel(c.month)}</span>
            <ChangeTable change={c} />
            <span className="mt-1 block text-[11px] text-slate-500">“{c.change_reason}” · {c.changed_by_name || 'Someone'} · {when(c.changed_at)}</span>
          </button>
          <PaidNote change={c} />
          <DecideButtons change={c} onDone={onDone} />
        </div>
      ))}
      {decided.map(c => (
        <button key={c.id} type="button" onClick={() => onOpen(changeLink(c))} className="mt-1.5 block w-full rounded-lg px-2 py-1.5 text-left text-xs text-slate-700 hover:bg-slate-50">
          <span className="font-bold text-slate-900">{c.name}</span>: your {monthLabel(c.month)} change was <b className={c.status === 'approved' ? 'text-emerald-700' : 'text-red-700'}>{c.status}</b>
          <span className="block text-[11px] text-slate-500">{c.decided_by_name || 'MD'} · {when(c.decided_at)}</span>
        </button>
      ))}
    </div>
  );
}
