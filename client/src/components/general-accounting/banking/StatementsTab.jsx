// Banking › Statements & matching (design 2026-11-20 §8.5; master design §4 row B14): Tally's bank reconciliation screen, simpler. For one
// account: the statement lines not matched yet and the book entries the bank has not passed, side by side; the suggestions (same amount,
// within three days, the same reference words or cheque number), each confirmed with a press or all the exact ones at once; a match picked
// by hand (one line to several entries, or several lines to one entry, the totals to the paisa); a draft voucher made from lines that are
// in no voucher yet (bank charges, interest, a customer's direct deposit); a line set aside with its reason; entries given their bank
// dates by hand; and, with F5, the matches already made in the period, each undone with a reason. Statements are imported here (I).
//
// Keys (scope 'Bank reconciliation', Tally's): F4 another account · I import a statement · S the reconciliation summary · F8 reconcile
// (the lines and entries picked, else every exact suggestion) · Alt+S the potential matches · Alt+F8 unlink a match · Alt+R reconcile by
// hand (bank dates) · F5 view the reconciled · F7 a voucher for each line picked · Alt+F7 one voucher for all of them. Our own: Ctrl+Alt+I
// set a line aside, Ctrl+Alt+H the account's statements.
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Link2, ListChecks } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, DataTable, Field, Input, KpiCard, KpiRow, Textarea, useToast } from '../../ui.jsx';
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
import { GA_CONFIDENCE_LABELS, gaAccountLabel, gaMatchProblem } from '../../../lib/general-accounting/banking.js';
import StatementImport from './StatementImport.jsx';
import { gaDocumentBlob } from '../collab/useRecordPanel.js';
import {
  AccountSelect, CONFIDENCE_TONE, Chip, Day, Money, NotConnected, PartyLink, ReadNotice, Skeleton, VoucherLink, Warnings, gaEnterWalks, useBankRead,
} from './parts.jsx';

const entryKey = e => `${e.voucher_id}:${e.line_no}`;
const lineAmount = l => l.deposit_paise || l.withdrawal_paise;
const entryAmount = e => e.debit_paise || e.credit_paise;

export default function StatementsTab({ book, can, accounts, account, setAccount, openTab, reloadAccounts }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const period = useGaPeriod();
  const [from, setFrom] = useState(period.from);
  const [to, setTo] = useState(period.to);
  const a = accounts?.find(x => x.id === account) ?? null;
  const usable = a && a.kind !== 'cash';
  const url = usable ? `/general-accounting/banking/matching?${new URLSearchParams({ account: String(account), from, to })}` : null;
  const { data, failed, reload } = useBankRead(url);
  const [pickedLines, setPickedLines] = useState(() => new Set());
  const [pickedEntries, setPickedEntries] = useState(() => new Set());
  const [showSuggestions, setShowSuggestions] = useState(true);
  const [showReconciled, setShowReconciled] = useState(false);
  const [pickedSet, setPickedSet] = useState(null);
  const [dialog, setDialog] = useState(null);       // { kind: 'import' | 'draft' | 'ignore' | 'manual' | 'undo' | 'statements', … }
  const mayReconcile = can('reconcile');
  const mayEnter = can('enter');

  // The document inbox hands a bank statement over as ?document=<id> (S7b, Inbox › a statement › Open Banking › Statements): its file is
  // fetched with the login's token and the import opens on it, for the account on screen; the word comes off the address once it is read,
  // so a reload does not import it again. A file that cannot be fetched is said, and the import can still be opened by hand.
  const [query, setQuery] = useSearchParams();
  const handed = /^\d+$/.test(query.get('document') ?? '') ? Number(query.get('document')) : null;
  useEffect(() => {
    if (handed == null || !a || !usable || !mayReconcile) return undefined;
    let live = true;
    (async () => {
      try {
        const [{ document: doc }, blob] = await Promise.all([api.get(`/general-accounting/documents/${handed}`), gaDocumentBlob(handed)]);
        if (!live) return;
        const name = doc?.file_name || `statement-${handed}.csv`;
        setDialog({ kind: 'import', start: { name, arrayBuffer: () => blob.arrayBuffer() } });
      } catch (e) {
        // api.js has already said a refusal of the document's read; the file's own fetch says nothing, so it is said here
        if (live && !e?.data) toast.error(e?.message || "The statement from the inbox couldn't be fetched. Import it by hand (I).");
      } finally {
        if (live) setQuery(prev => { const next = new URLSearchParams(prev); next.delete('document'); return next; }, { replace: true });
      }
    })();
    return () => { live = false; };
  }, [handed, a?.id, usable, mayReconcile]); // eslint-disable-line react-hooks/exhaustive-deps

  const lines = data?.lines ?? [];
  const entries = data?.entries ?? [];
  const openLines = lines.filter(l => l.status === 'unmatched');
  const selLines = openLines.filter(l => pickedLines.has(l.id));
  const selEntries = entries.filter(e => pickedEntries.has(entryKey(e)));
  const selectionProblem = selLines.length || selEntries.length ? gaMatchProblem(selLines, selEntries) : null;
  const exact = (data?.suggestions ?? []).filter(s => s.confidence === 'exact');
  const clear = () => { setPickedLines(new Set()); setPickedEntries(new Set()); };
  const after = async () => { clear(); await reload(); reloadAccounts?.(); };

  const confirm = async (lineIds, refs, method) => {
    try {
      const out = await api.post('/general-accounting/banking/matches', { bank_account_id: account, bank_line_ids: lineIds, entries: refs, method });
      toast.success(`Matched ${gaFormatINR(out.amount_paise)}`);
      for (const w of out.warnings ?? []) toast.info(w.message);
      await after();
    } catch (e) { noAnswer(e); await reload(); }
  };
  const confirmExact = async () => {
    try {
      const out = await api.post('/general-accounting/banking/matches/exact', { bank_account_id: account });
      toast.success(out.confirmed ? `${out.confirmed} exact match${out.confirmed === 1 ? '' : 'es'} confirmed` : 'No exact match to confirm');
      await after();
    } catch (e) { noAnswer(e); }
  };
  const reconcile = () => {
    if (selLines.length || selEntries.length) {
      if (selectionProblem) { toast.error(selectionProblem); return undefined; }
      return confirm(selLines.map(l => l.id), selEntries.map(e => ({ voucher_id: e.voucher_id, line_no: e.line_no })), 'manual');
    }
    return confirmExact();
  };
  const nextAccount = () => {
    const list = (accounts ?? []).filter(x => x.active && x.kind !== 'cash');
    if (!list.length) return;
    const at = list.findIndex(x => x.id === account);
    clear();
    setAccount(list[(at + 1) % list.length].id);
  };
  const draftable = selLines.length > 0 && selEntries.length === 0 && selLines.every(l => !l.drafted_voucher_id || ['discarded'].includes(l.drafted_status));
  const keys = [
    { key: 'F8', label: selLines.length || selEntries.length ? 'Reconcile the picked' : 'Reconcile the exact', hint: 'confirm the matches', run: reconcile, rail: true, group: 'Match',
      when: () => mayReconcile && usable && (selLines.length + selEntries.length > 0 ? !selectionProblem : exact.length > 0) },
    { key: 'Alt+S', label: showSuggestions ? 'Hide the potential matches' : 'Potential matches', run: () => setShowSuggestions(v => !v), rail: true, group: 'Match' },
    { key: 'Alt+R', label: 'Reconcile by hand', hint: 'bank dates for entries', run: () => setDialog({ kind: 'manual' }), rail: true, group: 'Match', when: () => mayReconcile && usable },
    { key: 'F5', label: showReconciled ? 'Hide the reconciled' : 'View the reconciled', run: () => setShowReconciled(v => !v), rail: true, group: 'Match' },
    { key: 'Alt+F8', label: 'Unlink', hint: 'undo the match picked', run: () => pickedSet && setDialog({ kind: 'undo', set: pickedSet }), rail: true, group: 'Match',
      when: () => mayReconcile && Boolean(pickedSet) },
    { key: 'F7', label: 'Create vouchers', hint: 'one for each line picked', run: () => setDialog({ kind: 'draft', mode: 'each' }), rail: true, group: 'Vouchers',
      when: () => mayEnter && draftable },
    { key: 'Alt+F7', label: 'One voucher', hint: 'for all the lines picked', run: () => setDialog({ kind: 'draft', mode: 'consolidated' }), rail: true, group: 'Vouchers',
      when: () => mayEnter && draftable && selLines.length > 1 && new Set(selLines.map(l => (l.deposit_paise ? 'in' : 'out'))).size === 1 },
    { key: 'Ctrl+Alt+I', label: 'Set aside', hint: 'a line that is no entry of ours', run: () => selLines.length === 1 && setDialog({ kind: 'ignore', line: selLines[0] }), rail: true, group: 'Lines',
      when: () => mayReconcile && selLines.length === 1 && selEntries.length === 0 },
    { key: 'I', label: 'Import a statement', run: () => setDialog({ kind: 'import' }), rail: true, group: 'Statements', when: () => can('import') && usable },
    { key: 'Ctrl+Alt+H', label: 'Statements', hint: 'imported for this account', run: () => setDialog({ kind: 'statements' }), rail: true, group: 'Statements', when: () => usable },
    { key: 'S', label: 'Reconciliation summary', run: () => openTab('reconciliation', { account }), rail: true, group: 'Statements', when: () => usable },
    { key: 'F4', label: 'Another account', run: nextAccount, rail: true, group: 'Statements' },
  ];
  useGaHotkeys(keys, { scope: 'Bank reconciliation', enabled: !dialog });

  const lineColumns = [
    { key: 'txn_date', label: 'Date', render: l => <Day day={l.txn_date} />, sortable: false },
    { key: 'description', label: 'On the statement', sortable: false, render: l => (
      <span className="block max-w-[20rem]">
        <span className="block truncate" title={l.description ?? ''}>{l.description ?? '—'}</span>
        {l.reference && <span className="block truncate text-[11px] text-[#86868B]">{l.reference}</span>}
        {l.status === 'ignored' && <span className="block text-[11px] text-amber-700">Set aside: {l.ignore_reason}</span>}
        {l.drafted_voucher_id && l.drafted_status !== 'discarded' && <span className="block text-[11px]">Voucher <VoucherLink id={l.drafted_voucher_id} number={l.drafted_number} status={l.drafted_status} /></span>}
      </span>) },
    { key: 'withdrawal_paise', label: 'Withdrawal', align: 'right', sortable: false, render: l => <Money paise={l.withdrawal_paise} blankZero /> },
    { key: 'deposit_paise', label: 'Deposit', align: 'right', sortable: false, render: l => <Money paise={l.deposit_paise} blankZero /> },
    { key: 'status', label: '', sortable: false, render: l => (l.status === 'ignored'
      ? <button type="button" className="text-[11px] font-semibold text-[#007AFF]" onClick={e => { e.stopPropagation(); restore(l); }}>Bring back</button> : null) },
  ];
  const entryColumns = [
    { key: 'voucher_date', label: 'Date', render: e => <Day day={e.voucher_date} />, sortable: false },
    { key: 'number', label: 'Voucher', sortable: false, render: e => <VoucherLink id={e.voucher_id} number={e.number} /> },
    { key: 'against', label: 'Particulars', sortable: false, render: e => (
      <span className="block max-w-[16rem]">
        {e.party_ledger_id ? <PartyLink id={e.party_ledger_id} name={e.party_name} /> : <span className="block truncate">{e.against ?? '—'}</span>}
        {(e.reference || e.cheque_no) && <span className="block truncate text-[11px] text-[#86868B]">{[e.cheque_no && `Cheque ${e.cheque_no}`, e.reference].filter(Boolean).join(' · ')}</span>}
      </span>) },
    { key: 'debit_paise', label: 'In', align: 'right', sortable: false, render: e => <Money paise={e.debit_paise} blankZero /> },
    { key: 'credit_paise', label: 'Out', align: 'right', sortable: false, render: e => <Money paise={e.credit_paise} blankZero /> },
  ];
  const restore = async l => {
    try { await api.post(`/general-accounting/banking/lines/${l.id}/restore`, {}); await reload(); } catch (e) { noAnswer(e); }
  };
  const byLine = useMemo(() => new Map(lines.map(l => [l.id, l])), [lines]);
  const byEntry = useMemo(() => new Map(entries.map(e => [entryKey(e), e])), [entries]);

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_14rem]">
      <div className="min-w-0">
        <div className="mb-3 flex flex-wrap items-end gap-2">
          <AccountSelect label="Account" className="w-full sm:w-96" accounts={accounts} kinds={['bank', 'card', 'wallet']} value={usable ? account : null} onChange={id => { clear(); setAccount(id); }} />
          {showReconciled && (
            <>
              <Field label="Reconciled from" className="w-40"><Input type="date" value={from} max={to} onChange={e => e.target.value && setFrom(e.target.value)} /></Field>
              <Field label="To" className="w-40"><Input type="date" value={to} min={from} onChange={e => e.target.value && setTo(e.target.value)} /></Field>
            </>
          )}
        </div>
        {!usable && <p className="py-10 text-center text-sm text-[#6E6E73]">Choose a bank account: cash has no statement to match (it is counted, on Accounts).</p>}
        <ReadNotice failed={failed} shown={Boolean(data)} what="the statement lines and entries" onRetry={reload} />
        {usable && !data && !failed && <Skeleton rows={6} />}
        {data && (
          <>
            <KpiRow cols={4}>
              <KpiCard compact label="Statement lines open" value={String(data.counts.unmatched)} sub="not in a match" />
              <KpiCard compact label="Book entries uncleared" value={String(data.counts.uncleared)} sub="the bank has not passed them" />
              <KpiCard compact icon={ListChecks} label="Exact suggestions" value={String(data.counts.exact)} sub="F8 confirms them all" onClick={() => setShowSuggestions(true)} />
              <KpiCard compact label="Set aside" value={String(data.counts.ignored)} sub="kept, never counted" />
            </KpiRow>
            {data.truncated && <p className="mb-2 text-xs text-[#6E6E73]">Only the first 3,000 open lines and entries are shown.</p>}

            {showSuggestions && data.suggestions.length > 0 && (
              <div className="ci-form-panel mb-4">
                <div className="ci-form-panel-title"><span>Potential matches</span>
                  {exact.length > 0 && mayReconcile && <Button size="sm" className="ml-auto" onClick={confirmExact}>{`Confirm the ${exact.length} exact (F8)`}</Button>}</div>
                <ul className="divide-y divide-slate-100">
                  {data.suggestions.map((s, i) => (
                    <li key={i} className="flex flex-wrap items-center gap-3 py-2 text-sm">
                      <Chip tone={CONFIDENCE_TONE[s.confidence]}>{GA_CONFIDENCE_LABELS[s.confidence]}</Chip>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{s.bank_line_ids.map(id => byLine.get(id)).filter(Boolean).map(l => `${gaDateText(l.txn_date)} ${l.description ?? ''}`).join(' + ')}</span>
                        <span className="block truncate text-xs text-[#6E6E73]">
                          ↔ {s.entries.map(r => byEntry.get(`${r.voucher_id}:${r.line_no}`)).filter(Boolean).map(e => `${e.number ?? 'entry'} ${gaDateText(e.voucher_date)}`).join(' + ')}
                          {' · '}{s.reasons.join(' · ')}
                        </span>
                      </span>
                      <span className="tabular-nums font-semibold">{gaFormatINR(s.amount_paise)}</span>
                      {mayReconcile && <Button size="sm" variant="secondary" onClick={() => confirm(s.bank_line_ids, s.entries, 'auto')}>Confirm</Button>}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="grid gap-4 xl:grid-cols-2">
              <div className="min-w-0">
                <div className="mb-1 text-[10px] font-bold uppercase tracking-[0.12em] text-[#86868B]">On the statement, not matched</div>
                <DataTable rows={lines} columns={lineColumns} dense serialNumber={false} selectable={mayReconcile || mayEnter}
                  selectedIds={[...pickedLines]} getRowId={l => l.id}
                  onToggleRow={(l, on) => { if (l.status !== 'unmatched') return; setPickedLines(s => { const n = new Set(s); if (on) n.add(l.id); else n.delete(l.id); return n; }); }}
                  onToggleAll={(rows, on) => setPickedLines(on ? new Set(rows.filter(l => l.status === 'unmatched').map(l => l.id)) : new Set())}
                  rowClass={l => (l.status === 'ignored' ? 'opacity-60' : '')}
                  empty={can('import') ? 'Nothing open. I imports the next statement.' : 'Nothing open on the statements.'} />
              </div>
              <div className="min-w-0">
                <div className="mb-1 text-[10px] font-bold uppercase tracking-[0.12em] text-[#86868B]">In the books, not cleared</div>
                <DataTable rows={entries} columns={entryColumns} dense serialNumber={false} selectable={mayReconcile}
                  selectedIds={[...pickedEntries]} getRowId={entryKey}
                  onToggleRow={(e, on) => setPickedEntries(s => { const n = new Set(s); if (on) n.add(entryKey(e)); else n.delete(entryKey(e)); return n; })}
                  onToggleAll={(rows, on) => setPickedEntries(on ? new Set(rows.map(entryKey)) : new Set())}
                  empty="Every entry of the account has been passed by the bank." />
              </div>
            </div>

            {(selLines.length > 0 || selEntries.length > 0) && (
              <div className="sticky bottom-16 z-20 mt-3 flex flex-wrap items-center gap-3 rounded-2xl border border-white/70 bg-white/90 px-4 py-2.5 text-sm shadow-lift backdrop-blur-xl">
                <span>{selLines.length} line{selLines.length === 1 ? '' : 's'} <b className="tabular-nums">{gaFormatINR(selLines.reduce((s, l) => s + lineAmount(l), 0))}</b></span>
                <Link2 size={14} className="text-slate-300" />
                <span>{selEntries.length} entr{selEntries.length === 1 ? 'y' : 'ies'} <b className="tabular-nums">{gaFormatINR(selEntries.reduce((s, e) => s + entryAmount(e), 0))}</b></span>
                {selectionProblem && selEntries.length > 0 && selLines.length > 0 && <span className="text-xs font-medium text-red-600">{selectionProblem}</span>}
                <span className="ml-auto flex gap-2">
                  {selLines.length > 0 && selEntries.length > 0 && mayReconcile && <Button size="sm" onClick={reconcile} disabled={Boolean(selectionProblem)}>Match (F8)</Button>}
                  {draftable && mayEnter && <Button size="sm" variant="secondary" onClick={() => setDialog({ kind: 'draft', mode: 'each' })}>Voucher (F7)</Button>}
                  <Button size="sm" variant="ghost" onClick={clear}>Clear</Button>
                </span>
              </div>
            )}

            {showReconciled && (
              <div className="ci-form-panel mt-4">
                <div className="ci-form-panel-title"><span>Reconciled from {gaDateText(data.from)} to {gaDateText(data.to)}</span></div>
                {data.sets.length === 0 && data.clearances.length === 0 ? <p className="text-sm text-[#6E6E73]">Nothing matched in this period.</p> : (
                  <ul className="divide-y divide-slate-100 text-sm">
                    {data.sets.map(set => (
                      <li key={set.set_key} className={`flex cursor-pointer flex-wrap items-center gap-3 rounded-lg px-2 py-2 ${pickedSet?.set_key === set.set_key ? 'bg-[#E1EFFF]' : 'hover:bg-slate-50'}`}
                        onClick={() => setPickedSet(p => (p?.set_key === set.set_key ? null : set))}>
                        <Chip tone={set.method === 'created' ? 'blue' : 'green'}>{set.method === 'created' ? 'Voucher made from it' : set.method === 'auto' ? 'Suggested' : 'By hand'}</Chip>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{set.lines.map(l => `${gaDateText(l.txn_date)} ${l.description ?? ''}`).join(' + ')}</span>
                          <span className="block truncate text-xs text-[#6E6E73]">↔ {set.entries.map(e => e.number).join(' + ')} · {set.made_by}</span>
                        </span>
                        <span className="tabular-nums font-semibold">{gaFormatINR(set.amount_paise)}</span>
                        {mayReconcile && <Button size="sm" variant="ghost" onClick={e => { e.stopPropagation(); setDialog({ kind: 'undo', set }); }}>Unlink</Button>}
                      </li>
                    ))}
                    {data.clearances.map(c => (
                      <li key={`c${c.id}`} className="flex flex-wrap items-center gap-3 px-2 py-2">
                        <Chip tone="grey">By hand</Chip>
                        <span className="min-w-0 flex-1"><VoucherLink id={c.voucher_id} number={c.number} /> cleared <Day day={c.bank_on} /> · {c.reason} · {c.made_by}</span>
                        <span className="tabular-nums font-semibold">{gaFormatINR(c.debit_paise || c.credit_paise)}</span>
                        {mayReconcile && <Button size="sm" variant="ghost" onClick={() => undoClearance(c)}>Undo</Button>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </>
        )}
        <NotConnected className="mt-4" title="Bank feeds" needs="Lines straight from the bank need its own interface (or an account aggregator) and an agreement; until then the statement is downloaded from the bank and imported here (I)." />
      </div>
      <ActionRail bindings={keys} title="Bank reconciliation" />

      {dialog?.kind === 'import' && a && <StatementImport account={a} start={dialog.start ?? null} onClose={() => setDialog(null)} onDone={async () => { setDialog(null); await reload(); reloadAccounts?.(); }} />}
      {dialog?.kind === 'draft' && <DraftDialog book={book} account={a} lines={selLines} mode={dialog.mode} onClose={() => setDialog(null)} onDone={async () => { setDialog(null); await after(); }} />}
      {dialog?.kind === 'ignore' && <ReasonDialog title="Set the line aside" intro={`${gaDateText(dialog.line.txn_date)} · ${dialog.line.description ?? ''} · ${gaFormatINR(lineAmount(dialog.line))}. It stays on the statement and out of the matching; the reconciliation lists it apart.`}
        onClose={() => setDialog(null)} onSubmit={async reason => { await api.post(`/general-accounting/banking/lines/${dialog.line.id}/ignore`, { reason }); setDialog(null); await after(); }} />}
      {dialog?.kind === 'undo' && <ReasonDialog title="Unlink the match" optional intro="The statement lines and the entries are open again. A reconciliation completed with this match is kept as it was, and shows it no longer holds."
        onClose={() => setDialog(null)} onSubmit={async reason => {
          const out = await api.post(`/general-accounting/banking/matches/${dialog.set.set_key}/undo`, { reason });
          for (const w of out.warnings ?? []) toast.info(w.message);
          setDialog(null); setPickedSet(null); await after();
        }} />}
      {dialog?.kind === 'manual' && <ManualDialog account={a} entries={entries} onClose={() => setDialog(null)} onDone={async () => { setDialog(null); await after(); }} />}
      {dialog?.kind === 'statements' && <StatementsDrawer account={a} can={can} onClose={() => setDialog(null)} onChanged={after} />}
    </div>
  );

  async function undoClearance(c) {
    try {
      const out = await api.post(`/general-accounting/banking/clearances/${c.id}/undo`, {});
      for (const w of out.warnings ?? []) toast.info(w.message);
      await after();
    } catch (e) { noAnswer(e); }
  }
}

// A reason, asked in a dialog (required unless `optional`); the write's refusal keeps it open.
function ReasonDialog({ title, intro, optional = false, onClose, onSubmit }) {
  const noAnswer = useNoAnswer();
  const [reason, setReason] = useState('');
  const go = async () => { try { await onSubmit(reason.trim() || null); } catch (e) { noAnswer(e); } };
  const keys = [{ key: 'Ctrl+A', label: 'Accept', run: go, inInputs: true, bar: true, when: () => optional || reason.trim() !== '' },
    { key: 'Esc', label: 'Quit', run: onClose, inInputs: true, bar: true }];
  useGaHotkeys(keys, { scope: title });
  return (
    <Modal open onClose={onClose} title={title}
      footer={<div className="flex w-full items-center justify-between gap-2"><KeyBar bindings={keys} sticky={false} />
        <span className="flex gap-2"><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={go} disabled={!optional && !reason.trim()}>Accept</Button></span></div>}>
      <p className="mb-3 text-sm text-[#515154]">{intro}</p>
      <Field label={optional ? 'Reason (optional)' : 'Reason'} required={!optional}><Textarea autoFocus value={reason} onChange={e => setReason(e.target.value)} /></Field>
    </Modal>
  );
}

// A voucher from statement lines (F7 one each, Alt+F7 one for all): the other side's ledger, the words; then, with Accept, each draft sent
// on by the normal path and, once posted, matched to its lines.
function DraftDialog({ book, account, lines, mode, onClose, onDone }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const [key] = useState(() => gaNewSaveKey());
  const [ledgerId, setLedgerId] = useState(null);
  const [narration, setNarration] = useState('');
  const [warnings, setWarnings] = useState([]);
  const total = lines.reduce((s, l) => s + lineAmount(l), 0);
  const make = async send => {
    try {
      const out = await api.post('/general-accounting/banking/lines/draft', { bank_account_id: account.id, bank_line_ids: lines.map(l => l.id), ledger_id: ledgerId,
        mode, narration: narration.trim() || null, client_key: key });
      let posted = 0;
      if (send) {
        for (const v of out.vouchers) {
          const sent = await api.post(`/general-accounting/vouchers/${v.id}/submit`, {});
          if (sent.voucher.status === 'posted') posted += 1;
        }
        if (posted) await api.post('/general-accounting/banking/matches/exact', { bank_account_id: account.id });
      }
      setWarnings(out.warnings ?? []);
      toast.success(send ? `${out.vouchers.length} voucher${out.vouchers.length === 1 ? '' : 's'} made${posted ? `, ${posted} posted and matched` : ', waiting for an Approver'}`
        : `${out.vouchers.length} draft${out.vouchers.length === 1 ? '' : 's'} made`);
      await onDone();
    } catch (e) { noAnswer(e); }
  };
  const keys = [
    { key: 'Ctrl+A', label: 'Accept and send on', run: () => make(true), inInputs: true, bar: true, when: () => ledgerId != null },
    { key: 'Ctrl+S', label: 'Draft only', run: () => make(false), inInputs: true, bar: true, when: () => ledgerId != null },
    { key: 'Esc', label: 'Quit', run: onClose, inInputs: true, bar: true },
  ];
  useGaHotkeys(keys, { scope: 'Voucher from the statement' });
  return (
    <Modal open onClose={onClose} title={mode === 'consolidated' ? `One voucher for ${lines.length} lines` : lines.length === 1 ? 'A voucher from the statement line' : `A voucher for each of ${lines.length} lines`}
      footer={<div className="flex w-full flex-wrap items-center justify-between gap-2"><KeyBar bindings={keys} sticky={false} />
        <span className="flex gap-2"><Button variant="secondary" onClick={() => make(false)} disabled={ledgerId == null}>Draft only</Button>
          <Button onClick={() => make(true)} disabled={ledgerId == null}>Accept and send on</Button></span></div>}>
      <div onKeyDown={gaEnterWalks} className="space-y-3">
        <ul className="max-h-40 divide-y divide-slate-100 overflow-y-auto rounded-xl border border-slate-200 text-sm">
          {lines.map(l => <li key={l.id} className="flex justify-between gap-3 px-3 py-1.5"><span className="truncate"><Day day={l.txn_date} /> · {l.description}</span>
            <span className="tabular-nums">{l.deposit_paise ? '+' : '−'}{gaFormatINR(lineAmount(l))}</span></li>)}
        </ul>
        <p className="text-sm">{lines[0]?.deposit_paise ? 'Money in: a receipt' : 'Money out: a payment'} of {gaFormatINR(total)} into the books of {gaAccountLabel(account)} (a contra when the other side is another bank or cash ledger).</p>
        <Field label="The other side" required hint="Bank charges, interest, a customer or a vendor… (a party's open bills are settled oldest first when it posts)">
          <LedgerPicker bookId={book.id} value={ledgerId} onChange={id => setLedgerId(id)} manualOnly />
        </Field>
        <Field label="Narration" hint="Blank: the statement's own words"><Input value={narration} onChange={e => setNarration(e.target.value)} /></Field>
        <Warnings list={warnings} />
      </div>
    </Modal>
  );
}

// Reconcile by hand (Alt+R, Tally's manual reconciliation): a bank date for each entry the bank passed that no statement here shows (one
// cleared before the first statement was imported, say). Only the entries given a date are cleared.
function ManualDialog({ account, entries, onClose, onDone }) {
  const noAnswer = useNoAnswer();
  const [days, setDays] = useState({});
  const [reason, setReason] = useState('');
  const given = entries.filter(e => /^\d{4}-\d{2}-\d{2}$/.test(days[entryKey(e)] ?? ''));
  const save = async () => {
    try {
      await api.post('/general-accounting/banking/clearances', { bank_account_id: account.id, reason: reason.trim() || null,
        entries: given.map(e => ({ voucher_id: e.voucher_id, line_no: e.line_no, bank_on: days[entryKey(e)] })) });
      await onDone();
    } catch (e) { noAnswer(e); }
  };
  const keys = [{ key: 'Ctrl+A', label: 'Accept', run: save, inInputs: true, bar: true, when: () => given.length > 0 },
    { key: 'Esc', label: 'Quit', run: onClose, inInputs: true, bar: true }];
  useGaHotkeys(keys, { scope: 'Reconcile by hand' });
  return (
    <Modal open wide onClose={onClose} title={`Reconcile ${gaAccountLabel(account)} by hand`}
      footer={<div className="flex w-full items-center justify-between gap-2"><KeyBar bindings={keys} sticky={false} />
        <span className="flex gap-2"><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={save} disabled={!given.length}>{`Clear ${given.length}`}</Button></span></div>}>
      <p className="mb-3 text-sm text-[#515154]">Type the day the bank passed each entry, from the bank's own record. An entry a statement line shows is better matched to it (F8).</p>
      <div onKeyDown={gaEnterWalks} className="max-h-[55vh] overflow-y-auto">
        <table className="w-full text-sm">
          <thead><tr className="text-left text-xs text-[#6E6E73]"><th className="py-1">Date</th><th>Voucher</th><th>Particulars</th><th className="text-right">In</th><th className="text-right">Out</th><th className="w-40">Bank date</th></tr></thead>
          <tbody>{entries.map(e => (
            <tr key={entryKey(e)} className="border-t border-slate-100">
              <td className="py-1"><Day day={e.voucher_date} /></td><td>{e.number}</td><td className="max-w-[14rem] truncate">{e.party_name ?? e.against}</td>
              <td className="text-right tabular-nums"><Money paise={e.debit_paise} blankZero /></td><td className="text-right tabular-nums"><Money paise={e.credit_paise} blankZero /></td>
              <td><Input type="date" value={days[entryKey(e)] ?? ''} onChange={ev => setDays(d => ({ ...d, [entryKey(e)]: ev.target.value }))} /></td>
            </tr>))}</tbody>
        </table>
        {!entries.length && <p className="py-6 text-center text-sm text-[#6E6E73]">No entry is waiting for the bank.</p>}
      </div>
      <Field label="Reason" className="mt-3" hint="Kept with each entry cleared"><Input value={reason} onChange={e => setReason(e.target.value)} placeholder="Cleared before the first statement was imported" /></Field>
    </Modal>
  );
}

// The account's statements (Ctrl+Alt+H), newest first; one opened shows its lines, and a statement imported by mistake is discarded.
function StatementsDrawer({ account, can, onClose, onChanged }) {
  const noAnswer = useNoAnswer();
  const list = useBankRead(`/general-accounting/bank-statements?account=${account.id}`);
  const [openId, setOpenId] = useState(null);
  const one = useBankRead(openId ? `/general-accounting/bank-statements/${openId}` : null);
  const [discarding, setDiscarding] = useState(false);
  return (
    <Drawer open onClose={onClose} title={`Statements of ${gaAccountLabel(account)}`} width="xl">
      {list.data == null ? <Skeleton /> : (
        <DataTable rows={list.data.statements} dense serialNumber={false} onRowClick={s => setOpenId(s.id)} empty="No statement imported yet." columns={[
          { key: 'period_from', label: 'Days', render: s => `${gaDateText(s.period_from)} – ${gaDateText(s.period_to)}` },
          { key: 'file_name', label: 'File', render: s => <span className="block max-w-[14rem] truncate">{s.file_name}</span> },
          { key: 'line_count', label: 'Lines', align: 'right' },
          { key: 'unmatched', label: 'Open', align: 'right' },
          { key: 'duplicate_count', label: 'Refused', align: 'right' },
          { key: 'status', label: 'Status', render: s => <Chip tone={s.status === 'reconciled' ? 'green' : s.status === 'discarded' ? 'grey' : 'blue'}>{s.status}</Chip> },
          { key: 'imported_by', label: 'By' },
        ]} />
      )}
      {one.data && (
        <div className="mt-4">
          <div className="mb-2 flex items-center gap-2">
            <span className="text-sm font-bold">{one.data.statement.file_name}</span>
            {can('import') && one.data.statement.status !== 'discarded' && <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setDiscarding(true)}>Discard</Button>}
          </div>
          <DataTable rows={one.data.lines} dense serialNumber={false} getRowId={l => l.id} columns={[
            { key: 'row_no', label: 'Row' }, { key: 'txn_date', label: 'Date', render: l => gaDateText(l.txn_date) },
            { key: 'description', label: 'Description', render: l => <span className="block max-w-[18rem] truncate">{l.description}</span> },
            { key: 'withdrawal_paise', label: 'Withdrawal', align: 'right', render: l => <Money paise={l.withdrawal_paise} blankZero /> },
            { key: 'deposit_paise', label: 'Deposit', align: 'right', render: l => <Money paise={l.deposit_paise} blankZero /> },
            { key: 'status', label: 'Status', render: l => <Chip tone={l.status === 'matched' ? 'green' : l.status === 'ignored' ? 'grey' : 'amber'}>{l.status === 'ignored' ? 'set aside' : l.status}</Chip> },
          ]} />
        </div>
      )}
      {discarding && <ReasonDialog title="Discard the statement" intro="Its lines are taken out, so the right file can come in. A statement whose lines were ever matched can't be discarded: undo the matches, or set the lines aside."
        onClose={() => setDiscarding(false)} onSubmit={async reason => {
          try { await api.post(`/general-accounting/bank-statements/${openId}/discard`, { reason }); setDiscarding(false); setOpenId(null); await list.reload(); await onChanged(); } catch (e) { noAnswer(e); throw e; }
        }} />}
    </Drawer>
  );
}
