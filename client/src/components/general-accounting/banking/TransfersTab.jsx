// Banking › Transfers (design 2026-11-20 §8.5): money between the book's accounts — bank to bank, cash withdrawn or deposited, a float
// topped up or brought back — each a contra voucher. A transfer is made in a dialog as a draft and, with Accept, sent on at once by the
// normal path (POST /general-accounting/vouchers/:id/submit): it posts, or waits for an Approver when the book's rule says so. Cash going
// below nothing, or a float past its limit, is said before and after, never refused.
//
// Keys (scope 'Transfers'): F4 a new transfer (Tally's contra key); in the dialog Ctrl+A accepts and sends on, Ctrl+S saves the draft
// only, F2 goes to the date, Esc quits.
import { useRef, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, DataTable, Field, Input, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import ActionRail from '../shell/ActionRail.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaDateText, gaNewSaveKey, gaStatusOf } from '../../../lib/general-accounting/voucher.js';
import { gaAccountLabel } from '../../../lib/general-accounting/banking.js';
import { AccountSelect, AmountField, Chip, Day, Money, ReadNotice, Skeleton, VoucherLink, Warnings, gaEnterWalks, gaFormBindings, useBankRead } from './parts.jsx';

export default function TransfersTab({ book, can, accounts, account, today }) {
  const period = useGaPeriod();
  const [form, setForm] = useState(false);
  const { data, failed, reload } = useBankRead(`/general-accounting/banking/transfers?${new URLSearchParams({ book: String(book.id), from: period.from, to: period.to })}`);
  const mayEnter = can('enter');
  const keys = [{ key: 'F4', label: 'New transfer', hint: 'a contra between two accounts', run: () => setForm(true), rail: true, when: () => mayEnter }];
  useGaHotkeys(keys, { scope: 'Transfers', enabled: !form });
  const columns = [
    { key: 'voucher_date', label: 'Date', render: t => <Day day={t.voucher_date} />, export: t => gaDateText(t.voucher_date) },
    { key: 'number', label: 'Voucher', render: t => <VoucherLink id={t.id} number={t.number} status={t.status} />, export: t => t.number ?? '' },
    { key: 'from_name', label: 'From', render: t => t.from_name ?? '—' },
    { key: 'to_name', label: 'To', render: t => t.to_name ?? '—' },
    { key: 'total_paise', label: 'Amount', align: 'right', render: t => <Money paise={t.total_paise} />, export: t => gaFormatINR(t.total_paise) },
    { key: 'status', label: 'Status', render: t => <Chip tone={t.status === 'posted' ? 'green' : t.status === 'submitted' ? 'amber' : 'grey'}>{gaStatusOf(t).label}</Chip>, export: t => gaStatusOf(t).label },
    { key: 'narration', label: 'Narration', render: t => <span className="block max-w-[20rem] truncate">{t.narration ?? ''}</span> },
  ];
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_13rem]">
      <div className="min-w-0">
        <ReadNotice failed={failed} shown={Boolean(data)} what="the transfers" onRetry={reload} />
        {data == null ? <Skeleton /> : (
          <DataTable rows={data.transfers} columns={columns} searchable searchPlaceholder="Type to find a transfer…"
            empty={mayEnter ? 'No transfers in this period. F4 makes one.' : 'No transfers in this period.'}
            {...(book.can_export ? { exportName: 'Transfers', exportSubtitle: `${book.name} · ${gaDateText(period.from)} to ${gaDateText(period.to)}` } : {})} />
        )}
      </div>
      <ActionRail bindings={keys} title="Transfers" />
      {form && <TransferForm book={book} accounts={accounts} account={account} today={today} onClose={() => setForm(false)} onDone={() => { setForm(false); reload(); }} />}
    </div>
  );
}

// A transfer, in a dialog. The draft is made, then (Accept) sent on; Save draft leaves it a draft for later.
export function TransferForm({ book, accounts, account, today, onClose, onDone, preset = {} }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const box = useRef(null);
  const [key] = useState(() => gaNewSaveKey());
  const [state, setState] = useState(() => ({
    from: preset.from ?? account ?? null, to: preset.to ?? null, amount: preset.amount ?? null, date: preset.date ?? today, narration: '', reference: '',
  }));
  const set = patch => setState(s => ({ ...s, ...patch }));
  const [done, setDone] = useState(null);
  const from = accounts?.find(a => a.id === state.from);
  const to = accounts?.find(a => a.id === state.to);
  const ready = state.from != null && state.to != null && state.from !== state.to && state.amount > 0 && /^\d{4}-\d{2}-\d{2}$/.test(state.date);
  const preview = [];
  if (from && state.amount && from.kind === 'cash' && from.balance_paise - state.amount < 0) preview.push({ message: `${gaAccountLabel(from)} holds ${gaFormatINR(from.balance_paise)} today: cash cannot go below nothing.` });
  if (to && state.amount && to.kind === 'cash' && to.float_limit_paise != null && to.balance_paise + state.amount > to.float_limit_paise) {
    preview.push({ message: `${gaAccountLabel(to)} would pass its float limit of ${gaFormatINR(to.float_limit_paise)}.` });
  }
  const make = async send => {
    try {
      const out = await api.post('/general-accounting/banking/transfers', {
        book_id: book.id, from_account_id: state.from, to_account_id: state.to, amount_paise: state.amount, transfer_on: state.date,
        narration: state.narration || null, reference: state.reference || null, client_key: key,
      });
      let voucher = out.voucher;
      if (send) voucher = (await api.post(`/general-accounting/vouchers/${voucher.id}/submit`, {})).voucher;
      setDone({ voucher, warnings: out.warnings });
      toast.success(voucher.status === 'posted' ? `Transfer posted: ${voucher.number}` : voucher.status === 'submitted' ? 'Transfer waiting for an Approver' : 'Transfer saved as a draft');
    } catch (e) { noAnswer(e); }
  };
  const keys = done
    ? [{ key: 'Ctrl+A', label: 'Done', run: onDone, inInputs: true, bar: true }, { key: 'Esc', label: 'Quit', run: onDone, bar: true }]
    : [...gaFormBindings({ accept: () => make(true), quit: onClose, boxRef: box, acceptLabel: 'Accept and send on', canAccept: () => ready }),
      { key: 'Ctrl+S', label: 'Save draft', run: () => make(false), inInputs: true, bar: true, when: () => ready }];
  useGaHotkeys(keys, { scope: 'Transfer' });
  return (
    <Modal open onClose={done ? onDone : onClose} title="Transfer between accounts"
      footer={<div className="flex w-full flex-wrap items-center justify-between gap-2"><KeyBar bindings={keys} sticky={false} />
        {!done && <span className="flex gap-2"><Button variant="secondary" onClick={() => make(false)} disabled={!ready}>Save draft</Button>
          <Button data-accept onClick={() => make(true)} disabled={!ready}>Accept and send on</Button></span>}</div>}>
      {done ? (
        <div className="space-y-3 text-sm">
          <p><VoucherLink id={done.voucher.id} number={done.voucher.number} status={done.voucher.status} /> — {gaStatusOf(done.voucher).label}, {gaFormatINR(state.amount)} from {gaAccountLabel(from)} to {gaAccountLabel(to)}.</p>
          <Warnings list={done.warnings} />
        </div>
      ) : (
        <div ref={box} onKeyDown={gaEnterWalks} className="grid gap-3 sm:grid-cols-[1fr_auto_1fr]">
          <AccountSelect label="From" accounts={accounts} value={state.from} onChange={v => set({ from: v })} />
          <ArrowRight className="mt-7 hidden text-slate-300 sm:block" size={18} />
          <AccountSelect label="To" accounts={accounts} value={state.to} onChange={v => set({ to: v })} />
          <div className="text-xs text-[#6E6E73]">{from ? `holds ${gaFormatINR(from.balance_paise, { drcr: true })}` : ''}</div><div />
          <div className="text-xs text-[#6E6E73]">{to ? `holds ${gaFormatINR(to.balance_paise, { drcr: true })}` : ''}</div>
          <AmountField label="Amount" required value={state.amount} onChange={v => set({ amount: v })} />
          <div />
          <Field label="Date"><Input data-ga-date type="date" value={state.date} onChange={e => set({ date: e.target.value })} /></Field>
          <Field label="Narration" className="sm:col-span-3"><Input value={state.narration} onChange={e => set({ narration: e.target.value })} placeholder="Float top-up for the shift supervisor" /></Field>
          <Field label="Reference" className="sm:col-span-3"><Input value={state.reference} onChange={e => set({ reference: e.target.value })} placeholder="Self cheque or UTR" /></Field>
          {state.from != null && state.from === state.to && <p className="text-sm font-medium text-red-600 sm:col-span-3">A transfer moves money between two different accounts.</p>}
          <Warnings list={preview} className="sm:col-span-3" />
        </div>
      )}
    </Modal>
  );
}
