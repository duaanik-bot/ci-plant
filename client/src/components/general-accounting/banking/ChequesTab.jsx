// Banking › Cheques (master design §4 rows B2, B44, B59, C5): the cheque register, post-dated cheques, cheque books, paying-in slips and the
// cheque print layout, one sub-tab each.
//
//   Register     every cheque issued from our books or received from a party: its state (issued, in hand, deposited, cleared — read from
//                its voucher's entry being matched or cleared by hand —, cancelled, bounced, stale), flagged when past its three months;
//                one opens in a drawer, to print, to change its state (Alt+S) or to open its voucher
//   Post-dated   the cheques dated ahead: those due today or before (their voucher is made now, never before its day) and those to come
//   Cheque books the ranges of leaves of each account, the next free leaf, a spoilt leaf cancelled
//   Paying-in    received cheques in hand and cash, put on a slip, printed, taken to the bank; the cash drafted as a contra
//   Printing     the account's cheque layout (CTS-2010 by default), in millimetres, with a test print on plain paper first
//
// Keys: Alt+C a new cheque (or slip, or book: the sub-tab's own), Alt+S the state of the cheque open, Alt+B the cheque books (Tally's
// "alter cheque book"), Ctrl+Alt+P post-dated (in the cheque's form: Tally's Ctrl+T, which the browser keeps).
import { useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../../../api.js';
import { Button, Checkbox, DataTable, Field, Input, Select, SubTabs, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import ActionRail from '../shell/ActionRail.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import Drawer from '../shell/Drawer.jsx';
import LedgerPicker from '../LedgerPicker.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaDateText, gaNewSaveKey } from '../../../lib/general-accounting/voucher.js';
import { gaQueryWith } from '../../../lib/general-accounting/page.js';
import {
  GA_CHEQUE_FIELDS, GA_CTS_LAYOUT, GA_DENOMINATIONS, gaAccountLabel, gaChequeLayoutOf, gaChequePrintFields, gaChequeStatusLabel, gaCountTotal,
} from '../../../lib/general-accounting/banking.js';
import {
  AccountSelect, AmountField, CHEQUE_TONE, Chip, Day, Money, PartyLink, ReadNotice, Skeleton, VoucherLink, Warnings, gaEnterWalks, gaFormBindings, useBankRead,
} from './parts.jsx';
import { ChequeSheet } from './Prints.jsx';

const VIEWS = [
  { key: 'register', label: 'Register' }, { key: 'pdc', label: 'Post-dated' }, { key: 'books', label: 'Cheque books' },
  { key: 'slips', label: 'Paying-in slips' }, { key: 'printing', label: 'Printing' },
];
const MOVES = { pending: ['cancelled', 'bounced'], issued: ['cancelled', 'stale'], received: ['cancelled', 'bounced', 'stale'], deposited: ['bounced', 'stale'] };

export default function ChequesTab(props) {
  const [params, setParams] = useSearchParams();
  const wanted = params.get('view');
  const view = VIEWS.some(v => v.key === wanted) ? wanted : 'register';
  const setView = key => setParams(previous => gaQueryWith(previous, { view: key === 'register' ? null : key }), { replace: true });
  return (
    <div>
      <SubTabs views={VIEWS} active={view} onChange={setView} className="mb-3" />
      {view === 'register' && <Register {...props} />}
      {view === 'pdc' && <PostDated {...props} />}
      {view === 'books' && <ChequeBooks {...props} />}
      {view === 'slips' && <Slips {...props} />}
      {view === 'printing' && <Printing {...props} />}
    </div>
  );
}

// ── The register ─────────────────────────────────────────────────────────────────────────────────────────────────

function chequeColumns() {
  return [
    { key: 'dated_on', label: 'Dated', render: c => <Day day={c.dated_on} />, export: c => c.dated_on },
    { key: 'cheque_no', label: 'No.', render: c => <span className="font-mono">{c.cheque_no}</span> },
    { key: 'direction', label: '', render: c => (c.direction === 'issued' ? 'Issued' : 'Received') },
    { key: 'party_name', label: 'Party', render: c => (c.party_ledger_id ? <PartyLink id={c.party_ledger_id} name={c.party_name ?? c.party_ledger_name} /> : (c.party_name ?? '—')),
      export: c => c.party_name ?? '' },
    { key: 'amount_paise', label: 'Amount', align: 'right', render: c => <Money paise={c.amount_paise} blankZero />, export: c => gaFormatINR(c.amount_paise) },
    { key: 'account_name', label: 'Account', render: c => gaAccountLabel({ name: c.account_name, account_last4: c.account_last4 }) },
    { key: 'voucher_number', label: 'Voucher', render: c => (c.voucher_id ? <VoucherLink id={c.voucher_id} number={c.voucher_number} status={c.voucher_status} /> : '—'), export: c => c.voucher_number ?? '' },
    { key: 'shown_status', label: 'State', render: c => (
      <span className="flex flex-wrap gap-1"><Chip tone={CHEQUE_TONE[c.shown_status]}>{gaChequeStatusLabel(c.shown_status)}{c.cleared_on ? ` ${gaDateText(c.cleared_on)}` : ''}</Chip>
        {c.past_validity && <Chip tone="red" title={`Valid until ${c.valid_until}`}>Past validity</Chip>}{c.due && <Chip tone="amber">Due</Chip>}</span>),
    export: c => gaChequeStatusLabel(c.shown_status) },
    { key: 'printed_count', label: 'Printed', align: 'right', render: c => (c.printed_count ? `${c.printed_count}×` : '') },
  ];
}

function Register({ book, can, accounts, account, openTab, today }) {
  const [direction, setDirection] = useState('');
  const [status, setStatus] = useState('');
  const [mine, setMine] = useState(true);
  const [form, setForm] = useState(null);
  const [openId, setOpenId] = useState(null);
  const [moving, setMoving] = useState(null);
  const query = new URLSearchParams({ book: String(book.id), ...(mine && account ? { account: String(account) } : {}), ...(direction ? { direction } : {}), ...(status ? { status } : {}) });
  const { data, failed, reload } = useBankRead(`/general-accounting/banking/cheques?${query}`);
  const open = data?.cheques.find(c => c.id === openId) ?? null;
  const mayEnter = can('enter');
  const keys = [
    { key: 'Alt+C', label: 'New cheque', hint: 'issued or received, post-dated too', run: () => setForm({}), rail: true, when: () => mayEnter },
    { key: 'Alt+S', label: 'Alter the state', hint: 'of the cheque open', run: () => open && setMoving(open), rail: true, when: () => mayEnter && Boolean(open && MOVES[open.status] && !open.cleared) },
    { key: 'Alt+B', label: 'Cheque books', run: () => openTab('cheques', { account, view: 'books' }), rail: true },
  ];
  useGaHotkeys(keys, { scope: 'Cheque register', enabled: !form && !moving });
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_13rem]">
      <div className="min-w-0">
        <div className="mb-3 flex flex-wrap items-end gap-3">
          <Field label="Direction" className="w-40"><Select value={direction} onChange={e => setDirection(e.target.value)}
            options={[{ value: '', label: 'Both' }, { value: 'issued', label: 'Issued' }, { value: 'received', label: 'Received' }]} /></Field>
          <Field label="State" className="w-44"><Select value={status} onChange={e => setStatus(e.target.value)}
            options={[{ value: '', label: 'Any' }, ...['issued', 'received', 'deposited', 'cleared', 'pdc', 'cancelled', 'bounced', 'stale'].map(s => ({ value: s, label: s === 'pdc' ? 'Post-dated' : gaChequeStatusLabel(s) }))]} /></Field>
          <Checkbox label="This account only" checked={mine} onChange={e => setMine(e.target.checked)} />
        </div>
        <ReadNotice failed={failed} shown={Boolean(data)} what="the cheques" onRetry={reload} />
        {data == null ? <Skeleton /> : (
          <>
            {data.past_validity.length > 0 && <Warnings className="mb-3" list={[{ message: `${data.past_validity.length} cheque${data.past_validity.length === 1 ? ' is' : 's are'} past three months from ${data.past_validity.length === 1 ? 'its' : 'their'} date and not cleared: a bank will not pay ${data.past_validity.length === 1 ? 'it' : 'them'}. Mark them stale (Alt+S) and reverse the voucher.` }]} />}
            <DataTable rows={data.cheques} columns={chequeColumns()} searchable searchPlaceholder="Type a cheque number, a party, an amount…" onRowClick={c => setOpenId(c.id)}
              empty="No cheques here." {...(book.can_export ? { exportName: 'Cheque register', exportSubtitle: book.name } : {})} />
          </>
        )}
      </div>
      <ActionRail bindings={keys} title="Cheques" />
      {open && <ChequeDrawer cheque={open} can={can} today={today} openTab={openTab} onClose={() => setOpenId(null)} onMove={() => setMoving(open)} onChanged={reload} />}
      {form && <ChequeForm book={book} accounts={accounts} account={account} today={today} preset={form} onClose={() => setForm(null)} onDone={c => { setForm(null); reload(); if (c) setOpenId(c.id); }} />}
      {moving && <StatusDialog cheque={moving} onClose={() => setMoving(null)} onDone={() => { setMoving(null); reload(); }} />}
    </div>
  );
}

function ChequeDrawer({ cheque: c, can, today, openTab, onClose, onMove, onChanged }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const makeVoucher = async () => {
    try {
      const out = await api.post(`/general-accounting/banking/cheques/${c.id}/voucher`, { client_key: gaNewSaveKey() });
      toast.success(`Draft ${out.voucher.voucher_type} made for ${gaDateText(c.dated_on)}: open it to send it on`);
      await onChanged();
    } catch (e) { noAnswer(e); }
  };
  const row = (label, value) => <div className="flex justify-between gap-4 border-b border-slate-100 py-1.5 text-sm"><span className="text-[#6E6E73]">{label}</span><span className="text-right font-medium">{value || '—'}</span></div>;
  return (
    <Drawer open onClose={onClose} width="lg" title={`Cheque ${c.cheque_no}`} subtitle={`${c.direction === 'issued' ? 'Issued' : 'Received'} · ${c.account_name}`}
      footer={<>
        {can('enter') && MOVES[c.status] && !c.cleared && <Button variant="secondary" onClick={onMove}>Alter the state (Alt+S)</Button>}
        {c.direction === 'issued' && ['issued', 'pending'].includes(c.status) && <Button variant="secondary" onClick={() => openTab('cheques', { print: 'cheque', cheque: c.id })}>Print the cheque</Button>}
        {c.status === 'pending' && c.due && can('enter') && <Button onClick={makeVoucher}>Make its voucher</Button>}
      </>}>
      <div className="mb-3 flex flex-wrap gap-1"><Chip tone={CHEQUE_TONE[c.shown_status]}>{gaChequeStatusLabel(c.shown_status)}</Chip>{c.post_dated && <Chip tone="amber">Post-dated</Chip>}
        {c.past_validity && <Chip tone="red">Past validity</Chip>}</div>
      {row('Dated', gaDateText(c.dated_on))}
      {row('Amount', gaFormatINR(c.amount_paise))}
      {row('Party', c.party_ledger_id ? <PartyLink id={c.party_ledger_id} name={c.party_name} /> : c.party_name)}
      {c.direction === 'received' && row('Drawn on', c.drawn_on)}
      {row('Voucher', c.voucher_id ? <VoucherLink id={c.voucher_id} number={c.voucher_number} status={c.voucher_status} /> : c.status === 'pending' ? `made on ${gaDateText(c.dated_on)} (${c.voucher_spec?.voucher_type ?? 'voucher'})` : null)}
      {row('Cleared', c.cleared_on ? gaDateText(c.cleared_on) : null)}
      {row('Good until', gaDateText(c.valid_until))}
      {c.slip_on && row('Paid in', `${gaDateText(c.slip_on)} (${c.slip_status})`)}
      {c.status_reason && row(`Why ${c.status}`, c.status_reason)}
      {row('Printed', c.printed_count ? `${c.printed_count} time${c.printed_count === 1 ? '' : 's'}, last by ${c.last_printed_by}` : null)}
      {c.status === 'pending' && !c.due && <p className="mt-3 text-xs text-[#6E6E73]">Its voucher is made on {gaDateText(c.dated_on)}, never before: a post-dated cheque is not in the books until its day.</p>}
    </Drawer>
  );
}

// A new cheque: issued for a payment of the account (the leaf the next free one, or typed) or received for a receipt, picked from the
// account's book; or post-dated (Ctrl+Alt+P), with the party and the amount of the voucher it becomes on its day.
function ChequeForm({ book, accounts, account, today, preset, onClose, onDone }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const box = useRef(null);
  const [key] = useState(() => gaNewSaveKey());
  const [s, setS] = useState(() => ({ account: preset.account ?? account, direction: preset.direction ?? 'issued', voucher: null, cheque_no: '', dated_on: '',
    post_dated: false, party: null, amount: null, drawn_on: '', narration: '' }));
  const set = patch => setS(x => ({ ...x, ...patch }));
  const since = `${String(Number(today.slice(0, 4)) - 1)}${today.slice(4)}`;
  const bookRead = useBankRead(s.account && !s.post_dated ? `/general-accounting/banking/book?${new URLSearchParams({ account: String(s.account), from: since, to: '2099-12-31' })}` : null);
  const options = useMemo(() => {
    const out = [];
    for (const e of bookRead.data?.entries ?? []) {
      const amount = s.direction === 'issued' ? e.credit_paise : e.debit_paise;
      if (amount > 0 && !e.cheque_no) out.push({ value: e.voucher_id, label: `${e.number} · ${gaDateText(e.voucher_date)} · ${e.party_name ?? e.against ?? ''} · ${gaFormatINR(amount)}` });
    }
    for (const p of bookRead.data?.pending ?? []) {
      const amount = s.direction === 'issued' ? p.credit_paise : p.debit_paise;
      if (amount > 0) out.push({ value: p.voucher_id, label: `${p.status === 'draft' ? 'Draft' : 'Waiting'} · ${gaDateText(p.voucher_date)} · ${p.narration ?? ''} · ${gaFormatINR(amount)}` });
    }
    return out;
  }, [bookRead.data, s.direction]);
  const [warnings, setWarnings] = useState([]);
  const ready = s.account != null && (s.post_dated ? (s.party != null && s.amount > 0 && /^\d{4}-\d{2}-\d{2}$/.test(s.dated_on)) : s.voucher != null)
    && (s.direction === 'issued' || /^\d{4,10}$/.test(s.cheque_no.trim()));
  const save = async () => {
    try {
      const out = await api.post('/general-accounting/banking/cheques', {
        bank_account_id: s.account, direction: s.direction, voucher_id: s.post_dated ? null : s.voucher, cheque_no: s.cheque_no.trim() || null,
        dated_on: s.dated_on || null, post_dated: s.post_dated, party_ledger_id: s.post_dated ? s.party : null, amount_paise: s.post_dated ? s.amount : null,
        drawn_on: s.drawn_on || null, narration: s.narration || null, client_key: key,
      });
      setWarnings(out.warnings);
      for (const w of out.warnings) toast.info(w.message);
      toast.success(`Cheque ${out.cheque.cheque_no} recorded`);
      onDone(out.cheque);
    } catch (e) { noAnswer(e); }
  };
  const keys = [...gaFormBindings({ accept: save, quit: onClose, boxRef: box, canAccept: () => ready }),
    { key: 'Ctrl+Alt+P', label: s.post_dated ? 'Not post-dated' : 'Post-dated', run: () => set({ post_dated: !s.post_dated }), inInputs: true, bar: true }];
  useGaHotkeys(keys, { scope: 'Cheque' });
  return (
    <Modal open onClose={onClose} title={s.direction === 'issued' ? 'Issue a cheque' : 'Record a received cheque'}
      footer={<div className="flex w-full flex-wrap items-center justify-between gap-2"><KeyBar bindings={keys} sticky={false} />
        <span className="flex gap-2"><Button variant="secondary" onClick={onClose}>Cancel</Button><Button data-accept onClick={save} disabled={!ready}>Save</Button></span></div>}>
      <div ref={box} onKeyDown={gaEnterWalks} className="grid gap-3 sm:grid-cols-2">
        <Field label="Cheque"><Select value={s.direction} onChange={e => set({ direction: e.target.value, voucher: null })}
          options={[{ value: 'issued', label: 'Issued by us' }, { value: 'received', label: 'Received from a party' }]} /></Field>
        <AccountSelect label={s.direction === 'issued' ? 'Drawn on' : 'To be paid into'} accounts={accounts} kinds={['bank']} value={s.account} onChange={v => set({ account: v, voucher: null })} />
        <div className="sm:col-span-2"><Checkbox label="Post-dated: dated ahead, its voucher made on its day (Ctrl+Alt+P)" checked={s.post_dated} onChange={e => set({ post_dated: e.target.checked })} /></div>
        {s.post_dated ? (
          <>
            <Field label={s.direction === 'issued' ? 'Pay to' : 'Received from'} required className="sm:col-span-2">
              <LedgerPicker bookId={book.id} value={s.party} onChange={id => set({ party: id })} manualOnly />
            </Field>
            <AmountField label="Amount" required value={s.amount} onChange={v => set({ amount: v })} />
            <Field label="Dated" required><Input data-ga-date type="date" value={s.dated_on} onChange={e => set({ dated_on: e.target.value })} /></Field>
            <Field label="Narration" className="sm:col-span-2"><Input value={s.narration} onChange={e => set({ narration: e.target.value })} /></Field>
          </>
        ) : (
          <>
            <Field label={s.direction === 'issued' ? 'The payment' : 'The receipt'} required className="sm:col-span-2" hint={options.length ? null : 'No voucher of the account without a cheque, in the last year'}>
              <Select value={s.voucher ?? ''} onChange={e => set({ voucher: e.target.value === '' ? null : Number(e.target.value) })} options={options}
                placeholder={bookRead.data ? 'Pick the voucher' : 'Loading…'} />
            </Field>
            <Field label="Dated" hint="Blank: the voucher's date"><Input data-ga-date type="date" value={s.dated_on} onChange={e => set({ dated_on: e.target.value })} /></Field>
          </>
        )}
        <Field label="Cheque no." required={s.direction === 'received'} hint={s.direction === 'issued' ? 'Blank: the next free leaf of the account\'s cheque books' : null}>
          <Input inputMode="numeric" value={s.cheque_no} onChange={e => set({ cheque_no: e.target.value.replace(/\D/g, '') })} />
        </Field>
        {s.direction === 'received' && <Field label="Drawn on (bank and branch)" className="sm:col-span-2"><Input value={s.drawn_on} onChange={e => set({ drawn_on: e.target.value })} /></Field>}
        <Warnings list={warnings} className="sm:col-span-2" />
      </div>
    </Modal>
  );
}

function StatusDialog({ cheque, onClose, onDone }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const moves = MOVES[cheque.status] ?? [];
  const [status, setStatus] = useState(moves[0] ?? '');
  const [reason, setReason] = useState('');
  const save = async () => {
    try {
      const out = await api.post(`/general-accounting/banking/cheques/${cheque.id}/status`, { status, reason });
      for (const w of out.warnings) toast.info(w.message);
      toast.success(`Cheque ${cheque.cheque_no}: ${gaChequeStatusLabel(status)}`);
      onDone();
    } catch (e) { noAnswer(e); }
  };
  const keys = gaFormBindings({ accept: save, quit: onClose, canAccept: () => Boolean(status && reason.trim()) });
  useGaHotkeys(keys, { scope: 'Cheque state' });
  return (
    <Modal open onClose={onClose} title={`Cheque ${cheque.cheque_no}: alter the state`}
      footer={<div className="flex w-full items-center justify-between gap-2"><KeyBar bindings={keys} sticky={false} /><Button onClick={save} disabled={!status || !reason.trim()}>Save</Button></div>}>
      <div onKeyDown={gaEnterWalks} className="space-y-3">
        <Field label="Now it is"><Select value={status} onChange={e => setStatus(e.target.value)} options={moves.map(m => ({ value: m, label: gaChequeStatusLabel(m) }))} /></Field>
        <Field label="Why" required><Textarea autoFocus value={reason} onChange={e => setReason(e.target.value)} /></Field>
        {cheque.voucher_id && <p className="text-xs text-[#6E6E73]">Its voucher stays in the books: reverse it from the voucher if the money did not move.</p>}
      </div>
    </Modal>
  );
}

// ── Post-dated ───────────────────────────────────────────────────────────────────────────────────────────────────

function PostDated({ book, can, today }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const { data, failed, reload } = useBankRead(`/general-accounting/banking/cheques?${new URLSearchParams({ book: String(book.id), status: 'pdc' })}`);
  const make = async c => {
    try {
      const out = await api.post(`/general-accounting/banking/cheques/${c.id}/voucher`, { client_key: gaNewSaveKey() });
      toast.success(`Draft ${out.voucher.voucher_type} made, dated ${gaDateText(c.dated_on)}`);
      await reload();
    } catch (e) { noAnswer(e); }
  };
  const columns = [...chequeColumns().filter(c => !['printed_count', 'voucher_number'].includes(c.key)),
    { key: 'make', label: '', sortable: false, render: c => (c.due && can('enter') ? <Button size="sm" onClick={e => { e.stopPropagation(); return make(c); }}>Make its voucher</Button> : null) }];
  return (
    <div>
      <ReadNotice failed={failed} shown={Boolean(data)} what="the post-dated cheques" onRetry={reload} />
      {data == null ? <Skeleton /> : (
        <>
          <div className="mb-1 text-[10px] font-bold uppercase tracking-[0.12em] text-[#86868B]">Due — dated {gaDateText(data.as_on ?? today)} or before</div>
          <DataTable rows={data.due} columns={columns} dense empty="Nothing due." />
          <div className="mb-1 mt-4 text-[10px] font-bold uppercase tracking-[0.12em] text-[#86868B]">To come</div>
          <DataTable rows={data.upcoming} columns={columns} dense empty="No post-dated cheque to come." />
          <p className="mt-3 text-xs text-[#6E6E73]">A post-dated cheque is not in the books until its day: its receipt or payment is drafted on or after that day, and posted by the normal path.</p>
        </>
      )}
    </div>
  );
}

// ── Cheque books ─────────────────────────────────────────────────────────────────────────────────────────────────

function ChequeBooks({ can, accounts, account, setAccount, today }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const a = accounts?.find(x => x.id === account);
  const usable = a && a.kind === 'bank';
  const { data, failed, reload } = useBankRead(usable ? `/general-accounting/banking/cheque-books?account=${account}` : null);
  const [form, setForm] = useState(false);
  const [spoil, setSpoil] = useState(false);
  const mayLedger = can('ledger');
  const keys = [
    { key: 'Alt+B', label: 'New cheque book', run: () => setForm(true), rail: true, when: () => mayLedger && Boolean(usable) },
    { key: 'Alt+X', label: 'Cancel a spoilt leaf', run: () => setSpoil(true), rail: true, when: () => can('enter') && Boolean(usable) },
  ];
  useGaHotkeys(keys, { scope: 'Cheque books', enabled: !form && !spoil });
  const close = async b => {
    try { await api.post(`/general-accounting/banking/cheque-books/${b.id}/close`, { reason: 'Used up' }); toast.success('Cheque book closed'); await reload(); } catch (e) { noAnswer(e); }
  };
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_13rem]">
      <div className="min-w-0">
        <AccountSelect label="Account" className="mb-3 w-full sm:w-96" accounts={accounts} kinds={['bank']} value={usable ? account : null} onChange={setAccount} />
        <ReadNotice failed={failed} shown={Boolean(data)} what="the cheque books" onRetry={reload} />
        {usable && (data == null ? <Skeleton /> : (
          <DataTable rows={data.books} dense empty="No cheque book recorded. Alt+B adds one." columns={[
            { key: 'first_text', label: 'Numbers', render: b => <span className="font-mono">{b.first_text}–{b.last_text}</span> },
            { key: 'leaves', label: 'Leaves', align: 'right' },
            { key: 'used', label: 'Used', align: 'right' },
            { key: 'next_no', label: 'Next free', render: b => <span className="font-mono">{b.next_no ?? '—'}</span> },
            { key: 'received_on', label: 'Came', render: b => (b.received_on ? <Day day={b.received_on} /> : '—') },
            { key: 'status', label: 'State', render: b => <Chip tone={b.status === 'active' ? 'green' : 'grey'}>{b.status === 'active' ? 'In use' : 'Closed'}</Chip> },
            { key: 'close', label: '', sortable: false, render: b => (mayLedger && b.status === 'active' ? <Button size="sm" variant="ghost" onClick={() => close(b)}>Close</Button> : null) },
          ]} />
        ))}
      </div>
      <ActionRail bindings={keys} title="Cheque books" />
      {form && <ChequeBookForm account={a} today={today} onClose={() => setForm(false)} onDone={() => { setForm(false); reload(); }} />}
      {spoil && <SpoilForm account={a} onClose={() => setSpoil(false)} onDone={() => { setSpoil(false); reload(); }} />}
    </div>
  );
}

function ChequeBookForm({ account, today, onClose, onDone }) {
  const noAnswer = useNoAnswer();
  const box = useRef(null);
  const [s, setS] = useState({ first: '', last: '', received_on: today, notes: '' });
  const ready = /^\d{1,9}$/.test(s.first) && /^\d{1,9}$/.test(s.last) && Number(s.last) >= Number(s.first);
  const save = async () => {
    try { await api.post('/general-accounting/banking/cheque-books', { bank_account_id: account.id, first_no: s.first, last_no: s.last, received_on: s.received_on || null, notes: s.notes || null }); onDone(); }
    catch (e) { noAnswer(e); }
  };
  const keys = gaFormBindings({ accept: save, quit: onClose, boxRef: box, canAccept: () => ready });
  useGaHotkeys(keys, { scope: 'Cheque book' });
  return (
    <Modal open onClose={onClose} title={`A cheque book for ${gaAccountLabel(account)}`}
      footer={<div className="flex w-full items-center justify-between gap-2"><KeyBar bindings={keys} sticky={false} /><Button data-accept onClick={save} disabled={!ready}>Save</Button></div>}>
      <div ref={box} onKeyDown={gaEnterWalks} className="grid gap-3 sm:grid-cols-2">
        <Field label="First leaf" required hint="As printed: 000101"><Input autoFocus inputMode="numeric" value={s.first} onChange={e => setS(x => ({ ...x, first: e.target.value.replace(/\D/g, '') }))} /></Field>
        <Field label="Last leaf" required><Input inputMode="numeric" value={s.last} onChange={e => setS(x => ({ ...x, last: e.target.value.replace(/\D/g, '') }))} /></Field>
        <Field label="Came on"><Input data-ga-date type="date" value={s.received_on} onChange={e => setS(x => ({ ...x, received_on: e.target.value }))} /></Field>
        <Field label="Notes"><Input value={s.notes} onChange={e => setS(x => ({ ...x, notes: e.target.value }))} /></Field>
      </div>
    </Modal>
  );
}

function SpoilForm({ account, onClose, onDone }) {
  const noAnswer = useNoAnswer();
  const [no, setNo] = useState('');
  const [reason, setReason] = useState('');
  const save = async () => { try { await api.post('/general-accounting/banking/cheques/spoil', { bank_account_id: account.id, cheque_no: no, reason }); onDone(); } catch (e) { noAnswer(e); } };
  const keys = gaFormBindings({ accept: save, quit: onClose, canAccept: () => /^\d+$/.test(no) && reason.trim() !== '' });
  useGaHotkeys(keys, { scope: 'Spoilt leaf' });
  return (
    <Modal open onClose={onClose} title="Cancel a spoilt leaf"
      footer={<div className="flex w-full items-center justify-between gap-2"><KeyBar bindings={keys} sticky={false} /><Button onClick={save} disabled={!/^\d+$/.test(no) || !reason.trim()}>Cancel the leaf</Button></div>}>
      <div onKeyDown={gaEnterWalks} className="grid gap-3">
        <Field label="Leaf number"><Input autoFocus inputMode="numeric" value={no} onChange={e => setNo(e.target.value.replace(/\D/g, ''))} /></Field>
        <Field label="Why" required><Textarea value={reason} onChange={e => setReason(e.target.value)} placeholder="Torn while writing" /></Field>
        <p className="text-xs text-[#6E6E73]">The number is used up and stays in the register as cancelled, with nothing on it.</p>
      </div>
    </Modal>
  );
}

// ── Paying-in slips ──────────────────────────────────────────────────────────────────────────────────────────────

function Slips({ book, can, accounts, account, setAccount, openTab, today }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const a = accounts?.find(x => x.id === account);
  const usable = a && a.kind === 'bank';
  const { data, failed, reload } = useBankRead(usable ? `/general-accounting/banking/deposit-slips?account=${account}` : null);
  const [form, setForm] = useState(false);
  const [openId, setOpenId] = useState(null);
  const keys = [{ key: 'Alt+C', label: 'New paying-in slip', run: () => setForm(true), rail: true, when: () => can('enter') && Boolean(usable) }];
  useGaHotkeys(keys, { scope: 'Deposit slips', enabled: !form && !openId });
  const slip = data?.slips.find(x => x.id === openId) ?? null;
  const act = async (path, body, done) => {
    try { await api.post(`/general-accounting/banking/deposit-slips/${slip.id}/${path}`, body ?? {}); toast.success(done); await reload(); } catch (e) { noAnswer(e); }
  };
  const [cashLedger, setCashLedger] = useState(null);
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_13rem]">
      <div className="min-w-0">
        <AccountSelect label="Paid into" className="mb-3 w-full sm:w-96" accounts={accounts} kinds={['bank']} value={usable ? account : null} onChange={setAccount} />
        <ReadNotice failed={failed} shown={Boolean(data)} what="the slips" onRetry={reload} />
        {usable && (data == null ? <Skeleton /> : (
          <>
            <p className="mb-2 text-sm text-[#515154]">{data.in_hand.length} received cheque{data.in_hand.length === 1 ? '' : 's'} in hand for this account, {gaFormatINR(data.in_hand.reduce((s, c) => s + c.amount_paise, 0))}.</p>
            <DataTable rows={data.slips} dense onRowClick={x => setOpenId(x.id)} empty="No slip yet. Alt+C makes one." columns={[
              { key: 'slip_on', label: 'Day', render: x => <Day day={x.slip_on} /> },
              { key: 'slip_ref', label: 'Slip no.', render: x => x.slip_ref ?? `#${x.id}` },
              { key: 'cheque_count', label: 'Cheques', align: 'right' },
              { key: 'cash_amount_paise', label: 'Cash', align: 'right', render: x => <Money paise={x.cash_amount_paise} blankZero /> },
              { key: 'total_paise', label: 'Total', align: 'right', render: x => <Money paise={x.total_paise} /> },
              { key: 'status', label: 'State', render: x => <Chip tone={x.status === 'deposited' ? 'green' : x.status === 'cancelled' ? 'grey' : 'amber'}>{x.status}</Chip> },
            ]} />
          </>
        ))}
      </div>
      <ActionRail bindings={keys} title="Paying-in" />
      {form && data && <SlipForm account={a} inHand={data.in_hand} today={today} onClose={() => setForm(false)} onDone={id => { setForm(false); reload(); setOpenId(id); }} />}
      {slip && (
        <Drawer open onClose={() => setOpenId(null)} title={`Paying-in slip ${slip.slip_ref ?? `#${slip.id}`}`} subtitle={`${gaDateText(slip.slip_on)} · ${slip.account_name}`}
          footer={<>
            <Button variant="secondary" onClick={() => openTab('cheques', { print: 'slip', slip: slip.id })}>Print</Button>
            {slip.status === 'draft' && can('enter') && <Button variant="secondary" onClick={() => act('cancel', { reason: 'Not taken to the bank' }, 'Slip cancelled')}>Cancel</Button>}
            {slip.status === 'draft' && can('enter') && <Button onClick={() => act('deposit', {}, 'Marked deposited')}>Mark deposited</Button>}
          </>}>
          <p className="text-sm">{slip.cheque_count} cheque{slip.cheque_count === 1 ? '' : 's'} {gaFormatINR(slip.cheque_total_paise)} · cash {gaFormatINR(slip.cash_amount_paise)} · total <b>{gaFormatINR(slip.total_paise)}</b></p>
          {slip.cash_amount_paise > 0 && (
            <div className="mt-4 rounded-xl border border-slate-200 p-3">
              <div className="text-sm font-semibold">The cash</div>
              {slip.contra_voucher_id ? <p className="text-sm">Drafted as <VoucherLink id={slip.contra_voucher_id} number={slip.contra_number} status={slip.contra_status} /> from {slip.cash_ledger_name}.</p> : can('enter') && (
                <div className="mt-2 flex flex-wrap items-end gap-2">
                  <Field label="From the cash ledger" className="min-w-[16rem] flex-1"><LedgerPicker bookId={book.id} value={cashLedger} onChange={id => setCashLedger(id)} /></Field>
                  <Button disabled={cashLedger == null} onClick={() => act('cash-contra', { cash_ledger_id: cashLedger, client_key: gaNewSaveKey() }, 'Contra drafted: open it to send it on')}>Draft the contra</Button>
                </div>
              )}
            </div>
          )}
        </Drawer>
      )}
    </div>
  );
}

function SlipForm({ account, inHand, today, onClose, onDone }) {
  const noAnswer = useNoAnswer();
  const box = useRef(null);
  const [key] = useState(() => gaNewSaveKey());
  const [picked, setPicked] = useState(() => new Set(inHand.map(c => c.id)));
  const [notes, setNotes] = useState({});
  const [day, setDay] = useState(today);
  const [ref, setRef] = useState('');
  const cleanNotes = Object.fromEntries(Object.entries(notes).filter(([, v]) => Number.isSafeInteger(v) && v > 0));
  let cash = 0;
  try { cash = gaCountTotal(cleanNotes); } catch { cash = 0; }
  const cheques = inHand.filter(c => picked.has(c.id));
  const total = cash + cheques.reduce((s, c) => s + c.amount_paise, 0);
  const save = async () => {
    try {
      const out = await api.post('/general-accounting/banking/deposit-slips', { bank_account_id: account.id, slip_on: day, slip_ref: ref || null, cheque_ids: [...picked],
        cash_notes: Object.keys(cleanNotes).length ? cleanNotes : null, client_key: key });
      onDone(out.slip.id);
    } catch (e) { noAnswer(e); }
  };
  const keys = gaFormBindings({ accept: save, quit: onClose, boxRef: box, canAccept: () => total > 0 });
  useGaHotkeys(keys, { scope: 'Paying-in slip' });
  return (
    <Modal open wide onClose={onClose} title={`Paying-in slip for ${gaAccountLabel(account)}`}
      footer={<div className="flex w-full flex-wrap items-center justify-between gap-2"><KeyBar bindings={keys} sticky={false} />
        <span className="flex items-center gap-3"><span className="text-sm font-semibold tabular-nums">{gaFormatINR(total)}</span><Button data-accept onClick={save} disabled={total <= 0}>Save the slip</Button></span></div>}>
      <div ref={box} onKeyDown={gaEnterWalks} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Day"><Input data-ga-date type="date" value={day} onChange={e => setDay(e.target.value)} /></Field>
          <Field label="Slip no. (the bank's counterfoil)"><Input value={ref} onChange={e => setRef(e.target.value)} /></Field>
        </div>
        <div className="text-[10px] font-bold uppercase tracking-[0.12em] text-[#86868B]">Cheques in hand</div>
        {inHand.length === 0 ? <p className="text-sm text-[#6E6E73]">No received cheque in hand for this account.</p> : (
          <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 text-sm">
            {inHand.map(c => (
              <li key={c.id} className="flex items-center gap-3 px-3 py-1.5">
                <Checkbox checked={picked.has(c.id)} onChange={e => setPicked(p => { const n = new Set(p); if (e.target.checked) n.add(c.id); else n.delete(c.id); return n; })} label="" />
                <span className="font-mono">{c.cheque_no}</span><span className="min-w-0 flex-1 truncate">{c.party_name} · {c.drawn_on ?? ''}</span><Day day={c.dated_on} />
                <Money paise={c.amount_paise} />
              </li>
            ))}
          </ul>
        )}
        <div className="text-[10px] font-bold uppercase tracking-[0.12em] text-[#86868B]">Cash, by the note</div>
        <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
          {GA_DENOMINATIONS.slice(0, 6).map(note => (
            <Field key={note} label={`₹${note} ×`}><Input inputMode="numeric" className="text-right" value={notes[note] ?? ''}
              onChange={e => { const v = e.target.value.trim(); setNotes(n => ({ ...n, [note]: v === '' ? undefined : (/^\d+$/.test(v) ? Number(v) : NaN) })); }} /></Field>
          ))}
        </div>
        <p className="text-sm">Cash {gaFormatINR(cash)} · cheques {gaFormatINR(total - cash)}</p>
      </div>
    </Modal>
  );
}

// ── Printing ─────────────────────────────────────────────────────────────────────────────────────────────────────

function Printing({ can, accounts, account, setAccount, openTab, reloadAccounts }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const a = accounts?.find(x => x.id === account);
  const usable = a && a.kind === 'bank';
  const [layout, setLayout] = useState(() => gaChequeLayoutOf(a?.cheque_layout));
  const [shownFor, setShownFor] = useState(a?.id ?? null);
  if (a && shownFor !== a.id) { setShownFor(a.id); setLayout(gaChequeLayoutOf(a.cheque_layout)); }
  const setField = (k, prop, v) => setLayout(l => ({ ...l, fields: { ...l.fields, [k]: { ...l.fields[k], [prop]: v } } }));
  const num = v => (v === '' ? '' : Number(v));
  const save = async next => {
    try { await api.put(`/general-accounting/banking/accounts/${a.id}/cheque-layout`, { layout: next }); toast.success(next ? 'Layout saved' : 'Back to the CTS-2010 layout'); await reloadAccounts(); }
    catch (e) { noAnswer(e); }
  };
  const sample = { amount_paise: 12345650, dated_on: '2027-01-18', party_name: 'Sample Payee (Demo)' };
  const preview = gaChequePrintFields(sample, layout);
  return (
    <div>
      <AccountSelect label="Account" className="mb-3 w-full sm:w-96" accounts={accounts} kinds={['bank']} value={usable ? account : null} onChange={setAccount} />
      {usable && (
        <div className="grid gap-4 xl:grid-cols-[22rem_minmax(0,1fr)]">
          <div className="ci-form-panel">
            <div className="ci-form-panel-title"><span>Where each field prints, in mm from the leaf's top-left corner</span></div>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Leaf width"><Input type="number" value={layout.width_mm} onChange={e => setLayout(l => ({ ...l, width_mm: num(e.target.value) }))} /></Field>
              <Field label="Leaf height"><Input type="number" value={layout.height_mm} onChange={e => setLayout(l => ({ ...l, height_mm: num(e.target.value) }))} /></Field>
              <Field label="Move all across"><Input type="number" value={layout.offset_x_mm} onChange={e => setLayout(l => ({ ...l, offset_x_mm: num(e.target.value) }))} /></Field>
              <Field label="Move all down"><Input type="number" value={layout.offset_y_mm} onChange={e => setLayout(l => ({ ...l, offset_y_mm: num(e.target.value) }))} /></Field>
              <Field label="Type size (pt)"><Input type="number" value={layout.font_pt} onChange={e => setLayout(l => ({ ...l, font_pt: num(e.target.value) }))} /></Field>
            </div>
            {GA_CHEQUE_FIELDS.map(f => (
              <div key={f.key} className="mt-2 grid grid-cols-[1fr_4.5rem_4.5rem] items-end gap-2">
                <span className="pb-2 text-xs font-medium">{f.label}</span>
                <Field label="x"><Input type="number" value={layout.fields[f.key].x} onChange={e => setField(f.key, 'x', num(e.target.value))} /></Field>
                <Field label="y"><Input type="number" value={layout.fields[f.key].y} onChange={e => setField(f.key, 'y', num(e.target.value))} /></Field>
              </div>
            ))}
            <div className="mt-2"><Checkbox label="Print A/c Payee across the corner" checked={layout.fields.ac_payee.show} onChange={e => setField('ac_payee', 'show', e.target.checked)} /></div>
            {can('ledger') && (
              <div className="mt-3 flex flex-wrap gap-2">
                <Button onClick={() => save(layout)}>Save the layout</Button>
                <Button variant="secondary" onClick={() => openTab('cheques', { print: 'cheque-test' })}>Test print (saved layout)</Button>
                <Button variant="ghost" onClick={() => { setLayout(gaChequeLayoutOf(null)); save(null); }}>Back to CTS-2010</Button>
              </div>
            )}
            <p className="mt-2 text-xs text-[#6E6E73]">The CTS-2010 figures are a starting point ({GA_CTS_LAYOUT.width_mm} × {GA_CTS_LAYOUT.height_mm} mm): print a test on plain paper, hold it over a blank leaf, and move what is off.</p>
          </div>
          <div className="min-w-0 overflow-x-auto">
            <ChequeSheet fields={preview.fields} layout={preview.layout} screen />
            {!preview.fits && <Warnings className="mt-2" list={[{ message: 'The amount in words needs more than two lines at this size: widen the lines or make the type smaller.' }]} />}
          </div>
        </div>
      )}
    </div>
  );
}
