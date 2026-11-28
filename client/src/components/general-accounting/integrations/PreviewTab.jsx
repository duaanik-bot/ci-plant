// Integrations › Preview & run (design 2026-11-20 §8.4): a dry run of one source over a period — every document, what it is to the books
// (new, in the books, waiting, changed since posting, deleted at the ERP, a problem, skipped) and for a new one the voucher a run would
// make — then the run itself. A preview writes nothing but its row in History. In review mode a run makes nothing by itself: tick the new
// documents to draft and draft them. Alt+V previews, Ctrl+A runs (after a confirmation), F2 moves to the period.
import { useMemo, useRef, useState } from 'react';
import { api } from '../../../api.js';
import { Button, ConfirmDialog, DataTable, Field, Select, useToast } from '../../ui.jsx';
import { useBookLedgers } from '../LedgerPicker.jsx';
import { PeriodFields } from '../ReportParts.jsx';
import Drawer from '../shell/Drawer.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { GA_INT_OUTCOME, GA_INT_STATE, GA_INT_TONE, gaIntChip, gaIntCountsText, gaIntModeOf } from '../../../lib/general-accounting/integrations.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { Chip, DocLink, Money, useInt, useIntData, VoucherLink } from './parts.jsx';

const STATES = ['new', 'problem', 'changed', 'deleted', 'waiting', 'in_books', 'skipped'];
const TYPE_WORD = { sales: 'Sales', receipt: 'Receipt', purchase: 'Purchase', payment: 'Payment', journal: 'Journal' };

export default function PreviewTab() {
  const { book, can, version, bump, source, setSource } = useInt();
  const toast = useToast();
  const period = useGaPeriod();
  const { data: catalogue } = useIntData(`/general-accounting/integrations/sources?book=${book.id}`, version);
  const sources = catalogue?.sources ?? [];
  const type = source && sources.some(s => s.type === source) ? source : sources[0]?.type ?? null;
  const current = sources.find(s => s.type === type);
  const today = period.date;
  const [range, setRange] = useState(() => ({ from: '', to: '' }));
  const [answer, setAnswer] = useState(null);       // { kind: 'preview' | 'run', ... }
  const [busy, setBusy] = useState(null);
  const [filter, setFilter] = useState('');
  const [picked, setPicked] = useState([]);
  const [plan, setPlan] = useState(null);
  const [confirm, setConfirm] = useState(false);
  const fromBox = useRef(null);
  const { ledgers } = useBookLedgers(book.id);
  const mayRun = can('integrate');
  const ruleOn = current?.rule?.enabled === true;
  const review = current?.rule?.mode === 'review';

  const body = () => ({ book_id: book.id, source_type: type, from: range.from || undefined, to: range.to || undefined });
  const doPreview = async () => {
    if (!type || busy || !mayRun) return;
    setBusy('preview');
    try {
      setAnswer({ kind: 'preview', ...(await api.post('/general-accounting/integrations/preview', body())) });
      setPicked([]);
      bump();
    } catch { /* api.js has said why */ } finally { setBusy(null); }
  };
  const doRun = async (ids = null) => {
    if (!type || busy || !mayRun) return;
    setBusy('run');
    try {
      const out = await api.post('/general-accounting/integrations/run', ids ? { book_id: book.id, source_type: type, source_ids: ids } : body());
      setAnswer({ kind: 'run', ...out });
      setPicked([]);
      toast?.success?.(`${current?.label}: ${gaIntCountsText(out.counts)}.`);
      bump();
    } catch { /* api.js has said why */ } finally { setBusy(null); setConfirm(false); }
  };

  const keys = [
    { key: 'Alt+V', label: 'Preview', run: doPreview, inInputs: true, bar: true, when: () => Boolean(type) && mayRun && !busy },
    { key: 'Ctrl+A', label: 'Run', run: () => setConfirm(true), inInputs: true, bar: true, when: () => Boolean(type) && mayRun && ruleOn && !busy },
    { key: 'F2', label: 'Period', run: () => fromBox.current?.querySelector('input')?.focus(), inInputs: true, rail: true },
  ];
  useGaHotkeys(keys, { scope: 'Integrations · Preview & run' });

  const rows = useMemo(() => {
    const items = answer?.items ?? [];
    const key = answer?.kind === 'run' ? 'outcome' : 'state';
    return filter ? items.filter(i => i[key] === filter) : items;
  }, [answer, filter]);
  const ledgerName = id => (ledgers ?? []).find(l => l.id === id)?.name ?? (id ? `#${id}` : 'A party ledger it makes');

  const columns = [
    { key: 'date', label: 'Date', width: 'w-[104px]', render: i => <span className="tabular-nums">{i.date ?? '—'}</span> },
    { key: 'doc_ref', label: 'Document', render: i => <DocLink url={i.doc_url}>{i.doc_ref}</DocLink>, searchValue: i => `${i.doc_ref} ${i.summary ?? ''}` },
    { key: 'party', label: 'Party', render: i => <span className="text-sm">{i.party ?? '—'}</span> },
    { key: 'summary', label: 'What', render: i => <span className="text-xs text-[#6E6E73]">{i.summary ?? ''}</span> },
    { key: 'amount_paise', label: 'Amount', align: 'right', render: i => <Money paise={i.amount_paise} /> },
    answer?.kind === 'run'
      ? { key: 'outcome', label: 'Done', render: i => <div><Chip map={GA_INT_OUTCOME} k={i.outcome} />{i.message && <div className="mt-0.5 max-w-[22rem] text-[11px] text-[#6E6E73]">{i.message}</div>}</div> }
      : { key: 'state', label: 'To the books', render: i => <div><Chip map={GA_INT_STATE} k={i.state} />{i.reason && <div className="mt-0.5 max-w-[22rem] text-[11px] text-[#6E6E73]">{i.reason}</div>}</div> },
    { key: 'voucher', label: 'Entry', sortable: false, render: i => (i.voucher ? <VoucherLink voucher={i.voucher} /> : i.plan ? (
      <button type="button" className="text-xs font-semibold text-brand-600 hover:underline" onClick={e => { e.stopPropagation(); setPlan(i); }}>
        {TYPE_WORD[i.plan.voucher_type]} · {gaFormatINR(i.plan.total_paise)} · {i.plan.lines.length} lines
      </button>
    ) : <span className="text-[#86868B]">—</span>) },
  ];
  const counts = answer?.counts ?? {};
  const chips = answer?.kind === 'run' ? Object.keys(GA_INT_OUTCOME) : STATES;

  return (
    <div className="space-y-4">
      <div className="ci-form-panel">
        <div className="flex flex-wrap items-end gap-3" ref={fromBox}>
          <Field label="Source" className="w-64">
            <Select value={type ?? ''} onChange={e => { setSource(e.target.value); setAnswer(null); }}
              options={sources.map(s => ({ value: s.type, label: s.label }))} placeholder="Choose a source…" />
          </Field>
          <PeriodFields from={range.from || answer?.window?.from || ''} to={range.to || answer?.window?.to || ''} onChange={setRange} />
          <div className="ml-auto flex gap-2">
            <Button variant="secondary" onClick={doPreview} disabled={!type || !mayRun || Boolean(busy)}>{busy === 'preview' ? 'Looking…' : 'Preview (Alt+V)'}</Button>
            <Button onClick={() => setConfirm(true)} disabled={!type || !mayRun || !ruleOn || Boolean(busy)}>{busy === 'run' ? 'Running…' : 'Run (Ctrl+A)'}</Button>
          </div>
        </div>
        <p className="mt-2 text-xs text-[#6E6E73]">
          {current ? <>{current.label}: {current.rule ? `${current.rule.enabled ? 'on' : 'off'}, ${gaIntModeOf(current.rule.mode).label.toLowerCase()} mode, version ${current.rule.version}` : 'no rule yet'}. </> : null}
          The period starts on the rule's first day when left empty{today ? `; today is ${today}` : ''}. Documents dated before the rule's first day are left to the opening balances.
        </p>
        {!mayRun && <p className="mt-1 text-xs text-[#86868B]">This login reads; previews and runs need the integrate right.</p>}
      </div>

      {answer && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => setFilter('')}
              className={`rounded-full px-3 py-1 text-xs font-semibold ${filter === '' ? 'bg-white shadow' : 'bg-[#1D1D1F]/[0.05] text-[#6E6E73]'}`}>
              All {answer.items.length}{answer.truncated ? '+' : ''}
            </button>
            {chips.filter(k => counts[k]).map(k => {
              const c = gaIntChip(answer.kind === 'run' ? GA_INT_OUTCOME : GA_INT_STATE, k);
              return (
                <button key={k} type="button" onClick={() => setFilter(filter === k ? '' : k)}
                  className={`rounded-full px-3 py-1 text-xs font-semibold ring-1 ring-inset ${filter === k ? 'ring-[#0A84FF]' : 'ring-transparent'} ${GA_INT_TONE[c.tone]}`}>
                  {c.label} {counts[k]} · {gaFormatINR(answer.totals?.[k] ?? 0)}
                </button>
              );
            })}
            <span className="ml-auto text-xs text-[#86868B]">
              {answer.kind === 'preview' ? `Preview #${answer.run.id}: nothing was written` : `Run #${answer.run.id}, version ${answer.run.rule_version}`}
              {answer.window ? ` · ${answer.window.from} to ${answer.window.to}` : ''}
            </span>
          </div>
          {review && answer.kind === 'preview' && (
            <div className="flex flex-wrap items-center gap-2 rounded-2xl bg-[#E1EFFF]/60 px-3 py-2 text-sm">
              <span>Review mode: nothing is made by itself. Tick the new documents to draft.</span>
              <Button size="sm" className="ml-auto" disabled={!picked.length || Boolean(busy) || !ruleOn} onClick={() => doRun(picked)}>
                Draft the {picked.length || ''} ticked
              </Button>
            </div>
          )}
          <DataTable columns={columns} rows={rows} getRowId={i => i.source_id} serialNumber={false}
            defaultSort={{ key: 'date', dir: 'asc' }} empty="Nothing in this period."
            selectable={review && answer.kind === 'preview'} selectedIds={picked}
            onToggleRow={(row, on) => { if (row?.state !== 'new') return; setPicked(p => (on ? [...new Set([...p, row.source_id])] : p.filter(x => x !== row.source_id))); }}
            onToggleAll={(list, on) => setPicked(on ? list.filter(r => r.state === 'new').map(r => r.source_id) : [])}
            exportName={`Integrations ${answer.kind} ${current?.label ?? type} ${book.code}`}
            exportSubtitle={`${book.name} · ${answer.window ? `${answer.window.from} to ${answer.window.to}` : 'the documents picked'}`} />
        </>
      )}
      {!answer && <p className="py-8 text-center text-sm text-slate-500">Preview a source to see what a run would post. Nothing is written by a preview.</p>}

      <KeyBar bindings={keys} />
      <ConfirmDialog open={confirm} onClose={() => setConfirm(false)} onConfirm={() => doRun()} confirmLabel="Run"
        title={`Run ${current?.label ?? ''}?`}
        message={current?.rule ? `${gaIntModeOf(current.rule.mode).says} Each new document is posted once; a document changed or deleted since posting becomes an exception.` : ''} />
      <Drawer open={Boolean(plan)} onClose={() => setPlan(null)} width="lg" title={plan ? `${plan.doc_ref}: what a run would post` : ''}
        subtitle={plan ? `${TYPE_WORD[plan.plan.voucher_type]} voucher dated ${plan.plan.voucher_date}` : null}>
        {plan && (
          <div className="space-y-3">
            <p className="text-sm text-[#1D1D1F]">{plan.plan.narration}</p>
            <table className="w-full text-sm">
              <thead><tr className="text-left text-[11px] uppercase tracking-wide text-[#86868B]"><th className="py-1">Ledger</th><th className="text-right">Dr</th><th className="text-right">Cr</th></tr></thead>
              <tbody>
                {plan.plan.lines.map((l, i) => (
                  // eslint-disable-next-line react/no-array-index-key
                  <tr key={i} className="border-t border-[#1D1D1F]/[0.06]">
                    <td className="py-1.5"><div className="font-semibold">{ledgerName(l.ledger_id)}</div>{l.narration && <div className="text-[11px] text-[#86868B]">{l.narration}</div>}</td>
                    <td className="text-right tabular-nums">{l.debit_paise ? gaFormatINR(l.debit_paise) : ''}</td>
                    <td className="text-right tabular-nums">{l.credit_paise ? gaFormatINR(l.credit_paise) : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {plan.plan.taxes > 0 && <p className="text-xs text-[#6E6E73]">{plan.plan.taxes} GST {plan.plan.taxes === 1 ? 'row' : 'rows'} go with it, for the returns.</p>}
            {plan.plan.allocation && <p className="text-xs text-[#6E6E73]">Bills: {plan.plan.allocation === 'pick' ? 'settles the bill it names' : 'oldest first (Auto)'}.</p>}
            {plan.plan.notes?.length > 0 && <ul className="list-disc pl-5 text-xs text-amber-800">{plan.plan.notes.map(n => <li key={n}>{n}</li>)}</ul>}
          </div>
        )}
      </Drawer>
    </div>
  );
}
