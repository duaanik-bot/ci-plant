// Banking › Bulk payments (master design §4 rows B60, C5): the posted payments of an account written to the bank's bulk-upload file, which a
// person uploads on the bank's own portal (online payment from here is not connected: W3). A payee is the bank's beneficiary code, its
// IFSC and the last four digits — never a whole account number, so that column is left blank for the portal. Each file is kept as it was
// made, with its SHA-256; a payment goes in one live file at a time (a second would pay it twice), until that file is cancelled. Every
// payment has its advice: a print on the letterhead, and the message as a WhatsApp or e-mail link the person sends themselves.
//
//   New file      the payments of a period, ticked, the bank's payment day; X makes the file and downloads it
//   Files         the files made, each with its payments, downloaded again or cancelled with a reason
//   Payees        the beneficiary details of each party ledger
//   Layout        the account's bank's upload layout: its columns and headings, the date format, the delimiter
//
// Keys (scope 'e-Payments'): X export the file (Tally's "export the instructions"); Alt+C a payee on Payees.
import { useMemo, useState } from 'react';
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
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaDateText, gaNewSaveKey } from '../../../lib/general-accounting/voucher.js';
import { gaQueryWith } from '../../../lib/general-accounting/page.js';
import {
  GA_PAYMENT_DATE_FORMATS, GA_PAYMENT_DELIMITERS, GA_PAYMENT_FIELDS, gaAccountLabel, gaIfscProblem, gaLast4, gaPaymentLayoutOf, gaPaymentLayoutProblem,
} from '../../../lib/general-accounting/banking.js';
import { AccountSelect, Chip, Day, Money, PartyLink, ReadNotice, Skeleton, VoucherLink, Warnings, gaEnterWalks, gaFormBindings, useBankRead } from './parts.jsx';

const VIEWS = [{ key: 'file', label: 'New file' }, { key: 'files', label: 'Files' }, { key: 'payees', label: 'Payees' }, { key: 'layout', label: 'Layout' }];

// Hand a file to the person: a download of its text. The browser saves it; nothing leaves the machine but by their hand.
function download(name, text) {
  const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// The view lives in the URL (?view=), as on Cheques, so a link, a reload and Back land on it.
export default function PaymentsTab(props) {
  const [params, setParams] = useSearchParams();
  const wanted = params.get('view');
  const view = VIEWS.some(v => v.key === wanted) ? wanted : 'file';
  const setView = key => setParams(previous => gaQueryWith(previous, { view: key === 'file' ? null : key }), { replace: true });
  return (
    <div>
      <SubTabs views={VIEWS} active={view} onChange={setView} className="mb-3" />
      {view === 'file' && <NewFile {...props} />}
      {view === 'files' && <Files {...props} />}
      {view === 'payees' && <Payees {...props} />}
      {view === 'layout' && <Layout {...props} />}
    </div>
  );
}

function NewFile({ book, can, accounts, account, setAccount, openTab, today }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const period = useGaPeriod();
  const a = accounts?.find(x => x.id === account);
  const usable = a && a.kind === 'bank';
  const [from, setFrom] = useState(period.from);
  const [to, setTo] = useState(period.to);
  const { data, failed, reload } = useBankRead(usable ? `/general-accounting/banking/payables?${new URLSearchParams({ account: String(account), from, to })}` : null);
  const [picked, setPicked] = useState(() => new Set());
  const [valueOn, setValueOn] = useState(today);
  const [result, setResult] = useState(null);
  const [key, setKey] = useState(() => gaNewSaveKey());
  const free = (data?.payments ?? []).filter(p => p.batch_id == null);
  const chosen = free.filter(p => picked.has(p.voucher_id));
  const total = chosen.reduce((s, p) => s + p.amount_paise, 0);
  const make = async () => {
    try {
      const out = await api.post('/general-accounting/banking/payment-batches', { bank_account_id: account, voucher_ids: chosen.map(p => p.voucher_id), value_on: valueOn, client_key: key });
      download(out.batch.file_name, out.batch.file_text);
      setResult(out); setPicked(new Set()); setKey(gaNewSaveKey());
      toast.success(`${out.batch.file_name}: ${out.batch.line_count} payment${out.batch.line_count === 1 ? '' : 's'}, ${gaFormatINR(out.batch.total_paise)}`);
      await reload();
    } catch (e) { noAnswer(e); }
  };
  const keys = [{ key: 'X', label: 'Export the file', hint: "the bank's bulk upload", run: make, rail: true, when: () => can('enter') && chosen.length > 0 }];
  useGaHotkeys(keys, { scope: 'e-Payments' });
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_13rem]">
      <div className="min-w-0">
        <div className="mb-3 flex flex-wrap items-end gap-2">
          <AccountSelect label="Paid from" className="w-full sm:w-96" accounts={accounts} kinds={['bank']} value={usable ? account : null} onChange={id => { setPicked(new Set()); setAccount(id); }} />
          <Field label="Payments from" className="w-40"><Input type="date" value={from} max={to} onChange={e => e.target.value && setFrom(e.target.value)} /></Field>
          <Field label="To" className="w-40"><Input type="date" value={to} min={from} onChange={e => e.target.value && setTo(e.target.value)} /></Field>
          <Field label="The bank pays on" className="w-40"><Input type="date" value={valueOn} onChange={e => setValueOn(e.target.value)} /></Field>
        </div>
        <ReadNotice failed={failed} shown={Boolean(data)} what="the payments" onRetry={reload} />
        {usable && (data == null ? <Skeleton /> : (
          <>
            <p className="mb-2 text-xs text-[#6E6E73]">Layout: {data.layout.name}{data.layout_is_default ? ' (the generic one: set the bank\'s own on Layout)' : ''}. Posted payments to a payee, not paid by cheque and not yet through the bank.</p>
            <DataTable rows={data.payments} getRowId={p => p.voucher_id} dense selectable selectedIds={[...picked]}
              onToggleRow={(p, on) => { if (p.batch_id != null) return; setPicked(s => { const n = new Set(s); if (on) n.add(p.voucher_id); else n.delete(p.voucher_id); return n; }); }}
              onToggleAll={(rows, on) => setPicked(on ? new Set(rows.filter(p => p.batch_id == null).map(p => p.voucher_id)) : new Set())}
              empty="No posted payment of this account to a payee in the period." columns={[
                { key: 'voucher_date', label: 'Date', render: p => <Day day={p.voucher_date} /> },
                { key: 'number', label: 'Voucher', render: p => <VoucherLink id={p.voucher_id} number={p.number} /> },
                { key: 'payee', label: 'Payee', render: p => <PartyLink id={p.payee_ledger_id} name={p.payee} /> },
                { key: 'beneficiary', label: 'Bank details', render: p => (p.missing.length ? <Chip tone="amber">{p.missing[0]}</Chip>
                  : <span className="text-xs">{[p.beneficiary.mode, p.beneficiary.beneficiary_code, p.beneficiary.ifsc, p.beneficiary.account_last4 && `••${p.beneficiary.account_last4}`].filter(Boolean).join(' · ')}</span>) },
                { key: 'amount_paise', label: 'Amount', align: 'right', render: p => <Money paise={p.amount_paise} /> },
                { key: 'batch_id', label: '', render: p => (p.batch_id != null ? <Chip tone="blue">{`In file #${p.batch_id}`}</Chip> : null) },
                { key: 'advice', label: '', sortable: false, render: p => <Button size="sm" variant="ghost" onClick={e => { e.stopPropagation(); openTab('payments', { print: 'advice', voucher: p.voucher_id }); }}>Advice</Button> },
              ]} />
            {chosen.length > 0 && (
              <div className="sticky bottom-16 z-20 mt-3 flex items-center gap-3 rounded-2xl border border-white/70 bg-white/90 px-4 py-2.5 text-sm shadow-lift backdrop-blur-xl">
                <span>{chosen.length} payment{chosen.length === 1 ? '' : 's'} · <b className="tabular-nums">{gaFormatINR(total)}</b></span>
                <Button size="sm" className="ml-auto" onClick={make}>Export the file (X)</Button>
              </div>
            )}
            {result && <Warnings className="mt-3" list={result.warnings} />}
          </>
        ))}
      </div>
      <ActionRail bindings={keys} title="Bulk payments" />
    </div>
  );
}

function Files({ can, accounts, account, setAccount }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const a = accounts?.find(x => x.id === account);
  const usable = a && a.kind === 'bank';
  const { data, failed, reload } = useBankRead(usable ? `/general-accounting/banking/payment-batches?account=${account}` : null);
  const [openId, setOpenId] = useState(null);
  const one = useBankRead(openId ? `/general-accounting/banking/payment-batches/${openId}` : null);
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState('');
  const cancel = async () => {
    try { await api.post(`/general-accounting/banking/payment-batches/${openId}/cancel`, { reason }); toast.success('File cancelled: its payments can go in another'); setCancelling(false); await Promise.all([reload(), one.reload()]); }
    catch (e) { noAnswer(e); }
  };
  return (
    <div>
      <AccountSelect label="Account" className="mb-3 w-full sm:w-96" accounts={accounts} kinds={['bank']} value={usable ? account : null} onChange={setAccount} />
      <ReadNotice failed={failed} shown={Boolean(data)} what="the files" onRetry={reload} />
      {usable && (data == null ? <Skeleton /> : (
        <DataTable rows={data.batches} dense onRowClick={b => setOpenId(b.id)} empty="No file made yet." columns={[
          { key: 'created_at', label: 'Made', render: b => String(b.created_at).slice(0, 10) },
          { key: 'file_name', label: 'File' }, { key: 'value_on', label: 'Pays on', render: b => <Day day={b.value_on} /> },
          { key: 'line_count', label: 'Payments', align: 'right' }, { key: 'total_paise', label: 'Total', align: 'right', render: b => <Money paise={b.total_paise} /> },
          { key: 'status', label: 'State', render: b => <Chip tone={b.status === 'exported' ? 'green' : 'grey'}>{b.status}</Chip> },
          { key: 'created_by', label: 'By' },
        ]} />
      ))}
      {one.data && (
        <Drawer open onClose={() => setOpenId(null)} width="lg" title={one.data.batch.file_name} subtitle={`${one.data.batch.layout_name} · SHA-256 ${one.data.batch.file_sha256.slice(0, 16)}…`}
          footer={<>
            {can('enter') && one.data.batch.status === 'exported' && <Button variant="secondary" onClick={() => setCancelling(true)}>Cancel the file</Button>}
            <Button onClick={() => download(one.data.batch.file_name, one.data.batch.file_text)}>Download again</Button>
          </>}>
          {one.data.batch.status === 'cancelled' && <Warnings className="mb-3" list={[{ message: `Cancelled by ${one.data.batch.cancelled_by}: ${one.data.batch.cancel_reason}` }]} />}
          <DataTable rows={one.data.items} dense columns={[
            { key: 'number', label: 'Voucher', render: i => <VoucherLink id={i.voucher_id} number={i.number} /> }, { key: 'payee', label: 'Payee' },
            { key: 'mode', label: 'Type' }, { key: 'amount_paise', label: 'Amount', align: 'right', render: i => <Money paise={i.amount_paise} /> },
            { key: 'status', label: '', render: i => (i.status === 'released' ? <Chip tone="grey">released</Chip> : null) },
          ]} />
          <pre className="mt-3 max-h-60 overflow-auto rounded-xl bg-slate-50 p-3 text-[11px] text-[#515154]">{one.data.batch.file_text}</pre>
        </Drawer>
      )}
      {cancelling && (
        <Modal open onClose={() => setCancelling(false)} title="Cancel the file"
          footer={<Button onClick={cancel} disabled={!reason.trim()}>Cancel the file</Button>}>
          <p className="mb-2 text-sm text-[#515154]">Only when the bank did not take it: its payments become free for another file.</p>
          <Field label="Why" required><Textarea autoFocus value={reason} onChange={e => setReason(e.target.value)} /></Field>
        </Modal>
      )}
    </div>
  );
}

function Payees({ book, can }) {
  const { data, failed, reload } = useBankRead(`/general-accounting/banking/beneficiaries?book=${book.id}`);
  const [form, setForm] = useState(null);
  const keys = [{ key: 'Alt+C', label: 'New payee', run: () => setForm({}), rail: true, when: () => can('ledger') }];
  useGaHotkeys(keys, { scope: 'Payees', enabled: !form });
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_13rem]">
      <div className="min-w-0">
        <ReadNotice failed={failed} shown={Boolean(data)} what="the payees" onRetry={reload} />
        {data == null ? <Skeleton /> : (
          <DataTable rows={data.beneficiaries} searchable onRowClick={b => can('ledger') && setForm(b)} empty="No payee yet. Alt+C adds one." columns={[
            { key: 'name', label: 'As the bank knows them' }, { key: 'ledger_name', label: 'Ledger' }, { key: 'beneficiary_code', label: 'Beneficiary code' },
            { key: 'ifsc', label: 'IFSC' }, { key: 'account_last4', label: 'A/c', render: b => (b.account_last4 ? `••${b.account_last4}` : '') }, { key: 'mode', label: 'Type' },
            { key: 'email', label: 'E-mail' }, { key: 'active', label: '', render: b => (b.active ? null : <Chip tone="grey">off</Chip>) },
          ]} />
        )}
      </div>
      <ActionRail bindings={keys} title="Payees" />
      {form && <PayeeForm book={book} payee={form} onClose={() => setForm(null)} onDone={() => { setForm(null); reload(); }} />}
    </div>
  );
}

function PayeeForm({ book, payee, onClose, onDone }) {
  const noAnswer = useNoAnswer();
  const [s, setS] = useState({ ledger_id: payee.ledger_id ?? null, name: payee.name ?? '', code: payee.beneficiary_code ?? '', ifsc: payee.ifsc ?? '', last4: payee.account_last4 ?? '',
    mode: payee.mode ?? 'NEFT', email: payee.email ?? '', phone: payee.phone ?? '', active: payee.active ?? true });
  const set = patch => setS(x => ({ ...x, ...patch }));
  const ifsc = gaIfscProblem(s.ifsc);
  const save = async () => {
    try {
      await api.post('/general-accounting/banking/beneficiaries', { book_id: book.id, ledger_id: s.ledger_id, name: s.name || null, beneficiary_code: s.code || null,
        ifsc: s.ifsc || null, account_last4: gaLast4(s.last4), mode: s.mode, email: s.email || null, phone: s.phone || null, active: s.active });
      onDone();
    } catch (e) { noAnswer(e); }
  };
  const keys = gaFormBindings({ accept: save, quit: onClose, canAccept: () => s.ledger_id != null && !ifsc });
  useGaHotkeys(keys, { scope: 'Payee' });
  return (
    <Modal open onClose={onClose} title={payee.id ? `Payee: ${payee.name}` : 'New payee'}
      footer={<div className="flex w-full items-center justify-between gap-2"><KeyBar bindings={keys} sticky={false} /><Button onClick={save} disabled={s.ledger_id == null || Boolean(ifsc)}>Save</Button></div>}>
      <div onKeyDown={gaEnterWalks} className="grid gap-3 sm:grid-cols-2">
        <Field label="Party ledger" required className="sm:col-span-2"><LedgerPicker bookId={book.id} value={s.ledger_id} onChange={id => set({ ledger_id: id })} disabled={Boolean(payee.id)} /></Field>
        <Field label="Name as the bank knows it" hint="Blank: the ledger's name"><Input value={s.name} onChange={e => set({ name: e.target.value })} /></Field>
        <Field label="Beneficiary code" hint="As registered on the bank's portal"><Input value={s.code} onChange={e => set({ code: e.target.value })} /></Field>
        <Field label="IFSC" hint={ifsc || ' '}><Input value={s.ifsc} onChange={e => set({ ifsc: e.target.value.toUpperCase() })} /></Field>
        <Field label="Account" hint={gaLast4(s.last4) ? `Kept: ••${gaLast4(s.last4)} only` : 'Only the last four digits are kept'}><Input inputMode="numeric" value={s.last4} onChange={e => set({ last4: e.target.value })} /></Field>
        <Field label="Payment type"><Select value={s.mode} onChange={e => set({ mode: e.target.value })} options={['NEFT', 'RTGS', 'IMPS', 'IFT'].map(m => ({ value: m, label: m === 'IFT' ? 'Within the bank' : m }))} /></Field>
        <Field label="E-mail (for the advice)"><Input value={s.email} onChange={e => set({ email: e.target.value })} /></Field>
        <Field label="Phone (for WhatsApp)"><Input value={s.phone} onChange={e => set({ phone: e.target.value })} /></Field>
        <div className="sm:col-span-2"><Checkbox label="In use" checked={s.active} onChange={e => set({ active: e.target.checked })} /></div>
      </div>
    </Modal>
  );
}

function Layout({ can, accounts, account, setAccount, reloadAccounts }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const a = accounts?.find(x => x.id === account);
  const usable = a && a.kind === 'bank';
  const [layout, setLayout] = useState(() => gaPaymentLayoutOf(a?.payment_layout));
  const [shownFor, setShownFor] = useState(a?.id ?? null);
  if (a && shownFor !== a.id) { setShownFor(a.id); setLayout(gaPaymentLayoutOf(a.payment_layout)); }
  const problem = gaPaymentLayoutProblem(layout);
  const setCol = (i, patch) => setLayout(l => ({ ...l, columns: l.columns.map((c, j) => (j === i ? { ...c, ...patch } : c)) }));
  const move = (i, by) => setLayout(l => { const cols = [...l.columns]; const j = i + by; if (j < 0 || j >= cols.length) return l; [cols[i], cols[j]] = [cols[j], cols[i]]; return { ...l, columns: cols }; });
  const save = async next => {
    try { await api.put(`/general-accounting/banking/accounts/${a.id}/payment-layout`, { layout: next }); toast.success(next ? 'Layout saved' : 'Back to the generic layout'); await reloadAccounts(); }
    catch (e) { noAnswer(e); }
  };
  const fieldOptions = useMemo(() => GA_PAYMENT_FIELDS.map(f => ({ value: f.key, label: f.label })), []);
  return (
    <div>
      <AccountSelect label="Account" className="mb-3 w-full sm:w-96" accounts={accounts} kinds={['bank']} value={usable ? account : null} onChange={setAccount} />
      {usable && (
        <div className="ci-form-panel max-w-4xl">
          <div className="grid gap-3 sm:grid-cols-4">
            <Field label="Name"><Input value={layout.name} onChange={e => setLayout(l => ({ ...l, name: e.target.value }))} /></Field>
            <Field label="Delimiter"><Select value={layout.delimiter} onChange={e => setLayout(l => ({ ...l, delimiter: e.target.value }))}
              options={GA_PAYMENT_DELIMITERS.map(d => ({ value: d, label: d === '\t' ? 'Tab' : d === ',' ? 'Comma' : d === ';' ? 'Semicolon' : 'Bar' }))} /></Field>
            <Field label="Dates"><Select value={layout.date_format} onChange={e => setLayout(l => ({ ...l, date_format: e.target.value }))} options={GA_PAYMENT_DATE_FORMATS.map(f => ({ value: f, label: f }))} /></Field>
            <div className="pt-6"><Checkbox label="Headings on the first row" checked={layout.header} onChange={e => setLayout(l => ({ ...l, header: e.target.checked }))} /></div>
          </div>
          <div className="mt-3 space-y-2">
            {layout.columns.map((c, i) => (
              <div key={i} className="grid grid-cols-[2rem_1fr_1fr_auto] items-center gap-2">
                <span className="text-xs text-[#86868B]">{i + 1}</span>
                <Select value={c.field} onChange={e => setCol(i, { field: e.target.value })} options={fieldOptions} />
                <Input value={c.header} onChange={e => setCol(i, { header: e.target.value })} />
                <span className="flex gap-1">
                  <Button size="sm" variant="ghost" onClick={() => move(i, -1)}>↑</Button><Button size="sm" variant="ghost" onClick={() => move(i, 1)}>↓</Button>
                  <Button size="sm" variant="ghost" onClick={() => setLayout(l => ({ ...l, columns: l.columns.filter((_, j) => j !== i) }))}>Remove</Button>
                </span>
              </div>
            ))}
            <Button size="sm" variant="secondary" onClick={() => setLayout(l => ({ ...l, columns: [...l.columns, { field: 'remarks', header: 'Remarks' }] }))}>Add a column</Button>
          </div>
          {problem && <p className="mt-2 text-sm font-medium text-red-600">{problem}</p>}
          {can('ledger') && (
            <div className="mt-3 flex gap-2">
              <Button onClick={() => save(layout)} disabled={Boolean(problem)}>Save the layout</Button>
              <Button variant="ghost" onClick={() => { setLayout(gaPaymentLayoutOf(null)); save(null); }}>Back to the generic layout</Button>
            </div>
          )}
          <p className="mt-2 text-xs text-[#6E6E73]">Map the columns to the bank's own bulk-upload template. The beneficiary's account number is always left blank: General Accounting keeps none; the bank's portal knows the payee by the beneficiary code.</p>
        </div>
      )}
    </div>
  );
}
