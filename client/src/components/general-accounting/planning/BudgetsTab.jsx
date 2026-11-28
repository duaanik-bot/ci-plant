// Planning › Budgets (design 2026-11-20 §8.1; master design rows A, B58). Props: { me, book, can }.
//
// The book's budgets (GET /general-accounting/books/:id/budgets), newest year first. Opening one shows its editor on the page (a budget is
// a workspace, not a dialog): rows by ledger or group × dimensions, twelve months each, April first (GET /general-accounting/budgets/:id).
// A draft's rows are typed in rupees, each month or a year's total spread evenly, and saved together (PUT …/lines: the rows are replaced
// as sent). The moves are planning.js' table: submit a draft (whoever keeps budgets), approve it or send it back with a reason (an
// Approver), archive it, and revise an approved one into a new draft version, which archives the old one when it is approved. "Copy last
// year's actuals" fills a draft from the posted actuals of the year before, by a dimension if asked, with an uplift. Every move is
// audited and listed under the budget, beside the RecordPanel (comments, tasks, documents).
//
// A department head's grant sees every budget with only their departments' rows, and sets only those rows of a draft (the server keeps
// the rest as they are). Keys: Alt+C creates a budget on the list; in the editor Ctrl+A saves the rows and Esc goes back to the list
// (asking first when rows were changed and not saved).
import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Copy, Plus, Trash2 } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, Checkbox, ConfirmDialog, DataTable, Field, Input, Select, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import { Chip, FieldError } from '../SetupParts.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import RecordPanel from '../RecordPanel.jsx';
import LedgerPicker, { useBookLedgers } from '../LedgerPicker.jsx';
import useFormWrite from '../useFormWrite.js';
import useNoAnswer from '../useNoAnswer.js';
import usePlanningRead from './usePlanningRead.js';
import DimsPicker from './DimsPicker.jsx';
import ActionRail from '../shell/ActionRail.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaExportProps, gaUnsorted } from '../../../lib/general-accounting/reports.js';
import { gaGroupChoices } from '../../../lib/general-accounting/setup.js';
import { gaAmountText, gaDateText, gaParseAmountText } from '../../../lib/general-accounting/voucher.js';
import {
  GA_BUDGET_MOVES, gaBudgetMove, gaBudgetRowKey, gaBudgetStatusOf, gaDimsText, gaRowTotal, gaSpreadEvenly,
} from '../../../lib/general-accounting/planning.js';

const keepListEsc = e => { if (e.key === 'Escape' && document.querySelector('[data-ci-overlay].glass')) e.stopPropagation(); };
const StatusChip = ({ status }) => { const s = gaBudgetStatusOf(status); return <Chip tone={s.tone}>{s.label}</Chip>; };

export default function BudgetsTab({ me, book, can }) {
  const read = usePlanningRead(`/general-accounting/books/${book.id}/budgets`);
  const [openId, setOpenId] = useState(null);
  const [creating, setCreating] = useState(false);
  const budgets = read.data?.budgets ?? null;
  const mayKeep = can('budget') && read.data?.scoped !== true;

  const keys = [mayKeep && { key: 'Alt+C', label: 'Create a budget', rail: true, when: () => !creating && !openId, run: () => setCreating(true) }].filter(Boolean);
  useGaHotkeys(keys, { scope: 'Budgets', enabled: !openId });

  if (openId) return <BudgetEditor me={me} book={book} can={can} id={openId} onBack={() => setOpenId(null)} onOpen={setOpenId} />;

  const columns = [
    { key: 'name', label: 'Budget', card: 'title',
      render: r => <button type="button" className="text-left font-semibold text-brand-600 hover:underline" onClick={() => setOpenId(r.id)}>{r.name}</button> },
    { key: 'year_label', label: 'Year', card: 'subtitle' },
    { key: 'version', label: 'Version', align: 'right', card: 'detail', render: r => `v${r.version}` },
    { key: 'status', label: 'Status', card: 'detail', export: r => gaBudgetStatusOf(r.status).label, render: r => <StatusChip status={r.status} /> },
    { key: 'total_paise', label: 'Total', align: 'right', card: 'metric', export: r => r.total_paise / 100,
      render: r => <span className="tabular-nums">{gaFormatINR(r.total_paise)}</span> },
    { key: 'approved_by', label: 'Approved by', card: 'detail', render: r => r.approved_by ?? '' },
    { key: 'created_by', label: 'Made by', card: 'detail' },
  ];

  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_12.5rem]">
      <div className="min-w-0">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-slate-500">
            {read.data?.scoped ? 'Your departments’ rows of each budget.' : 'Each budget is for one financial year, by ledger or group, dimension and month.'}
          </p>
          {mayKeep && <Button onClick={() => setCreating(true)}><Plus size={14} /> New budget</Button>}
        </div>
        <LoadNotice failed={read.failed} shown={Boolean(budgets)} what="the budgets" onRetry={read.reload} />
        <DataTable rows={budgets ?? []} columns={columns} serialNumber={false} getRowId={r => r.id} onRowClick={r => setOpenId(r.id)}
          rowClass={r => (r.status === 'archived' ? 'opacity-60' : '')}
          empty={budgets ? 'No budgets yet.' : read.failed ? 'The list couldn’t load' : 'Loading…'}
          {...gaExportProps(book, { name: 'Budgets', subtitle: book.name })} />
      </div>
      <ActionRail bindings={keys} title="Budgets" />
      {creating && (
        <NewBudget book={book} years={read.data?.years ?? []} onClose={() => setCreating(false)}
          onMade={async budget => { setCreating(false); await read.reload(); setOpenId(budget.id); }} onFailed={read.reload} />
      )}
    </div>
  );
}

function NewBudget({ book, years, onClose, onMade, onFailed }) {
  const toast = useToast();
  const { problems, attempt } = useFormWrite();
  const [form, setForm] = useState({ year_id: years[0]?.id ?? '', name: '', notes: '' });
  const set = patch => setForm(f => ({ ...f, ...patch }));
  const ready = form.year_id !== '' && form.name.trim() !== '';
  const save = async () => {
    let made = null;
    const ok = await attempt(async () => { made = (await api.post(`/general-accounting/books/${book.id}/budgets`, form)).budget; }, { onFail: onFailed });
    if (!ok || !made) return;
    toast.success(`${made.name} made — a draft`);
    await onMade(made);
  };
  const keys = [
    { key: 'Ctrl+A', label: 'Accept', bar: true, inInputs: true, when: () => ready, run: () => { save(); } },
    { key: 'Esc', label: 'Quit', bar: true, inInputs: true, when: () => !document.querySelector('[data-ci-overlay].glass'), run: onClose },
  ];
  useGaHotkeys(keys, { scope: 'New budget' });
  return (
    <Modal open onClose={onClose} title="New budget"
      footer={<><div className="mr-auto"><KeyBar bindings={keys} sticky={false} /></div><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={save} disabled={!ready}>Create</Button></>}>
      <div className="space-y-3" onKeyDown={keepListEsc}>
        <Field label="Financial year" required>
          <Select options={years.map(y => ({ value: y.id, label: y.label }))} value={form.year_id} onChange={e => set({ year_id: e.target.value === '' ? '' : Number(e.target.value) })} />
          <FieldError>{problems.year_id}</FieldError>
        </Field>
        <Field label="Name" required>
          <Input autoFocus value={form.name} maxLength={100} placeholder="Expense budget 2027-28" onChange={e => set({ name: e.target.value })} />
          <FieldError>{problems.name}</FieldError>
        </Field>
        <Field label="Notes">
          <Textarea value={form.notes} maxLength={2000} onChange={e => set({ notes: e.target.value })} />
        </Field>
        <FieldError>{problems.form}</FieldError>
      </div>
    </Modal>
  );
}

// ── The editor ────────────────────────────────────────────────────────────────────────────────────────────────────

// A row as the editor holds it: the server's row with each month's text beside its paise, and the year's total text.
const editRow = row => ({ ...row, key: gaBudgetRowKey(row), texts: row.months.map(gaAmountText), errors: Array(12).fill(null), totalText: '' });

function BudgetEditor({ me, book, can, id, onBack, onOpen }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const read = usePlanningRead(`/general-accounting/budgets/${id}`);
  const dimsRead = usePlanningRead(`/general-accounting/books/${book.id}/dimensions`);
  const groupsRead = usePlanningRead(`/general-accounting/books/${book.id}/groups`);
  const { ledgers } = useBookLedgers(book.id);
  const view = read.data;
  const budget = view?.budget ?? null;
  const scoped = view?.scoped === true;
  const dimensions = (dimsRead.data?.dimensions ?? []).filter(d => d.active !== false);
  const editable = budget?.status === 'draft' && can('budget');
  const [rows, setRows] = useState(null);               // the rows being edited, or null for the server's
  const [adding, setAdding] = useState({ kind: 'ledger', id: '' });
  const [move, setMove] = useState(null);               // 'reject' (asks a reason), 'archive', 'revise' (ask to be sure)
  const [copying, setCopying] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => { setRows(null); }, [id]);
  const shown = rows ?? (view?.rows ?? []).map(editRow);
  const changed = rows !== null;
  const names = useMemo(() => new Map([...(ledgers ?? []).map(l => [`l${l.id}`, l.name]), ...(groupsRead.data?.groups ?? []).map(g => [`g${g.id}`, g.name])]), [ledgers, groupsRead.data]);
  const nameOf = r => r.name ?? names.get(r.ledger_id != null ? `l${r.ledger_id}` : `g${r.group_id}`) ?? '…';

  const editRows = fn => setRows(rs => fn(rs ?? (view?.rows ?? []).map(editRow)));
  const setMonth = (key, m, text) => editRows(rs => rs.map(r => {
    if (r.key !== key) return r;
    const { paise, error } = gaParseAmountText(text);
    const texts = [...r.texts]; texts[m] = text;
    const months = [...r.months]; months[m] = error ? r.months[m] : paise;
    const errors = [...r.errors]; errors[m] = null;
    return { ...r, texts, months, errors: error ? Object.assign(errors, { [m]: error }) : errors };
  }));
  const settleMonth = (key, m) => editRows(rs => rs.map(r => {
    if (r.key !== key) return r;
    const { paise, error } = gaParseAmountText(r.texts[m]);
    const texts = [...r.texts]; const errors = [...r.errors];
    if (error) errors[m] = error; else { texts[m] = gaAmountText(paise); errors[m] = null; }
    return { ...r, texts, errors };
  }));
  const spread = key => editRows(rs => rs.map(r => {
    if (r.key !== key || String(r.totalText).trim() === '') return r;
    const { paise, error } = gaParseAmountText(r.totalText);
    if (error) { toast.error(error); return r; }
    const months = gaSpreadEvenly(paise);
    return { ...r, months, texts: months.map(gaAmountText), errors: Array(12).fill(null), totalText: '' };
  }));
  const setDims = (key, dims) => editRows(rs => rs.map(r => (r.key === key ? { ...r, dims, key: gaBudgetRowKey({ ...r, dims }) } : r)));
  const removeRow = key => editRows(rs => rs.filter(r => r.key !== key));
  const addRow = () => {
    if (adding.id === '') return;
    const row = editRow({ ledger_id: adding.kind === 'ledger' ? adding.id : null, group_id: adding.kind === 'group' ? adding.id : null, dims: {}, months: Array(12).fill(0) });
    editRows(rs => (rs.some(r => r.key === row.key) ? rs : [...rs, row]));
    setAdding(a => ({ ...a, id: '' }));
  };

  const saveRows = async () => {
    if (!rows) return;
    if (rows.some(r => r.errors.some(Boolean))) { toast.error('A month cannot be read: put it right first.'); return; }
    const dup = rows.find((r, i) => rows.findIndex(x => x.key === r.key) !== i);
    if (dup) { toast.error(`${nameOf(dup)} is there twice with the same dimensions: one row each.`); return; }
    setBusy(true);
    try {
      await api.put(`/general-accounting/budgets/${id}/lines`, { rows: rows.map(r => ({ ledger_id: r.ledger_id, group_id: r.group_id, dims: r.dims, months: r.months })) });
      toast.success('Budget saved');
      setRows(null);
      await read.reload();
    } catch (e) { noAnswer(e); } finally { setBusy(false); }
  };
  const act = async (path, body = {}, said) => {
    setBusy(true);
    try {
      const answer = await api.post(`/general-accounting/budgets/${id}/${path}`, body);
      toast.success(said);
      setMove(null);
      await read.reload();
      return answer;
    } catch (e) { noAnswer(e); await read.reload(); return null; } finally { setBusy(false); }
  };
  const back = () => { if (changed) setLeaving(true); else onBack(); };

  const status = budget?.status;
  const may = action => Boolean(budget) && gaBudgetMove(status, action).ok;
  const keys = [
    editable && { key: 'Ctrl+A', label: 'Save the rows', bar: true, inInputs: true, when: () => changed && !busy, run: () => { saveRows(); } },
    { key: 'Esc', label: 'Back to budgets', bar: true, inInputs: true, when: () => !document.querySelector('[data-ci-overlay]'), run: back },
    !scoped && can('budget') && may('submit') && { key: '', label: GA_BUDGET_MOVES.submit.label, rail: true, when: () => !changed && !busy,
      run: () => { act('submit', {}, 'Submitted for approval'); } },
    !scoped && can('approve') && may('approve') && { key: '', label: 'Approve', rail: true, when: () => !busy, run: () => { act('approve', {}, 'Budget approved'); } },
    !scoped && can('approve') && may('reject') && { key: '', label: 'Send back', rail: true, run: () => setMove('reject') },
    !scoped && editable && { key: '', label: "Copy last year's actuals", rail: true, when: () => !changed, run: () => setCopying(true) },
    !scoped && can('budget') && status === 'approved' && { key: '', label: 'Revise (new version)', rail: true, run: () => setMove('revise') },
    !scoped && may('archive') && (status === 'approved' ? can('approve') : can('budget')) && { key: '', label: 'Archive', rail: true, run: () => setMove('archive') },
  ].filter(Boolean);
  useGaHotkeys(keys, { scope: 'Budget' });

  const months = view?.months ?? [];
  const total = shown.reduce((s, r) => s + gaRowTotal(r), 0);
  const overlap = shown.some(r => r.group_id != null) && shown.some(r => r.ledger_id != null);

  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_12.5rem]">
      <div className="min-w-0">
        <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
          <Button size="sm" variant="ghost" onClick={back}><ArrowLeft size={14} /> Budgets</Button>
          <span className="text-slate-400">›</span>
          <span className="font-semibold text-[#1D1D1F]">{budget?.name ?? '…'}</span>
          {budget && <span className="text-xs text-slate-500">{budget.year_label} · version {budget.version}</span>}
          {budget && <StatusChip status={budget.status} />}
          {budget?.approved_by && <span className="text-xs text-slate-500">approved by {budget.approved_by}</span>}
        </div>
        <LoadNotice failed={read.failed} shown={Boolean(view)} what="this budget" onRetry={read.reload} />
        {scoped && <p className="mb-2 text-xs text-slate-500">Showing your departments’ rows only.</p>}
        {budget?.status === 'approved' && <p className="mb-2 text-xs text-slate-500">An approved budget is kept as it was. Revise it to make a new version to change.</p>}

        {view && (
          <div className="overflow-x-auto rounded-2xl border border-[#1D1D1F]/[0.06] bg-white/60" onKeyDown={keepListEsc}>
            <table className="min-w-full text-xs">
              <thead className="bg-[#1D1D1F]/[0.03] text-[10px] font-bold uppercase tracking-wide text-[#86868B]">
                <tr>
                  <th className="sticky left-0 z-10 min-w-[14rem] bg-[#F5F5F7] px-3 py-2 text-left">Ledger or group · dimensions</th>
                  {months.map(m => <th key={m.month_no} className="min-w-[6.5rem] px-2 py-2 text-right">{m.label.slice(0, 3)}</th>)}
                  <th className="min-w-[7.5rem] px-2 py-2 text-right">Year</th>
                  {editable && <th className="px-1" />}
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1D1D1F]/[0.05]">
                {shown.map(r => (
                  <tr key={r.key} className="align-top">
                    <td className="sticky left-0 z-10 bg-white/95 px-3 py-2">
                      <div className="font-semibold text-[#1D1D1F]">{nameOf(r)}{r.group_id != null && <span className="ml-1 font-normal text-slate-400">(group)</span>}</div>
                      {editable ? (
                        <div className="mt-1 flex flex-wrap gap-1"><DimsPicker dimensions={dimensions} dims={r.dims} lineKey={r.key} label={nameOf(r)} onChange={dims => setDims(r.key, dims)} /></div>
                      ) : (
                        <div className="text-[11px] text-slate-500">{gaDimsText(r.dims, dimsRead.data?.dimensions) || 'All lines'}</div>
                      )}
                    </td>
                    {r.months.map((p, m) => (
                      <td key={m} className="px-1 py-1.5 text-right tabular-nums">
                        {editable ? (
                          <>
                            <Input value={r.texts[m]} inputMode="decimal" aria-label={`${nameOf(r)} ${months[m]?.label}`}
                              className={`!h-8 !px-2 text-right text-xs tabular-nums ${r.errors[m] ? '!border-red-400 !ring-2 !ring-red-200' : ''}`}
                              onChange={e => setMonth(r.key, m, e.target.value)} onBlur={() => settleMonth(r.key, m)} />
                            {r.errors[m] && <span className="block text-[10px] text-red-600">{r.errors[m]}</span>}
                          </>
                        ) : <span className="block px-1 py-1.5">{p ? gaFormatINR(p).replace(/^₹/, '') : ''}</span>}
                      </td>
                    ))}
                    <td className="px-1 py-1.5 text-right font-semibold tabular-nums">
                      {editable ? (
                        <Input value={r.totalText} placeholder={gaAmountText(gaRowTotal(r)) || '0.00'} title="Type a year's total and leave the box: it is spread evenly over the twelve months"
                          className="!h-8 !px-2 text-right text-xs font-semibold tabular-nums" inputMode="decimal"
                          onChange={e => editRows(rs => rs.map(x => (x.key === r.key ? { ...x, totalText: e.target.value } : x)))}
                          onBlur={() => spread(r.key)} onKeyDown={e => { if (e.key === 'Enter') spread(r.key); }} />
                      ) : <span className="block px-1 py-1.5">{gaFormatINR(gaRowTotal(r))}</span>}
                    </td>
                    {editable && (
                      <td className="px-1 py-1.5">
                        <button type="button" aria-label={`Remove ${nameOf(r)}`} onClick={() => removeRow(r.key)}
                          className="mt-1 flex h-7 w-7 items-center justify-center rounded-full text-[#86868B] hover:bg-red-50 hover:text-red-600"><Trash2 size={13} /></button>
                      </td>
                    )}
                  </tr>
                ))}
                {!shown.length && (
                  <tr><td colSpan={months.length + 3} className="px-3 py-6 text-center text-sm text-slate-500">
                    {editable ? 'No rows yet. Add a ledger or group below, or copy last year’s actuals.' : 'This budget has no rows.'}
                  </td></tr>
                )}
              </tbody>
              {shown.length > 0 && (
                <tfoot>
                  <tr className="border-t border-[#1D1D1F]/[0.10] font-bold">
                    <td className="sticky left-0 bg-white/95 px-3 py-2">Total</td>
                    {months.map((m, i) => <td key={m.month_no} className="px-2 py-2 text-right tabular-nums">{gaFormatINR(shown.reduce((s, r) => s + (r.months[i] ?? 0), 0)).replace(/^₹/, '')}</td>)}
                    <td className="px-2 py-2 text-right tabular-nums">{gaFormatINR(total)}</td>
                    {editable && <td />}
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )}
        {overlap && <p className="mt-2 text-xs text-amber-700">A group row and the ledgers under it each count their own actuals: their totals overlap.</p>}

        {editable && view && (
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <div className="inline-flex rounded-full border border-white/60 bg-[#1D1D1F]/[0.05] p-0.5" role="radiogroup" aria-label="Add a row for">
              {[['ledger', 'Ledger'], ['group', 'Group']].map(([k, label]) => (
                <button key={k} type="button" role="radio" aria-checked={adding.kind === k} onClick={() => setAdding({ kind: k, id: '' })}
                  className={`rounded-full px-3 py-1 text-xs font-semibold ${adding.kind === k ? 'bg-white text-[#1D1D1F] shadow' : 'text-[#6E6E73]'}`}>{label}</button>
              ))}
            </div>
            <div className="min-w-[16rem] flex-1">
              {adding.kind === 'ledger' ? (
                <LedgerPicker bookId={book.id} ledgers={ledgers} value={adding.id === '' ? null : adding.id} onChange={value => setAdding(a => ({ ...a, id: value ?? '' }))} placeholder="Add a ledger…" />
              ) : (
                <Select options={gaGroupChoices(groupsRead.data?.groups ?? []).map(g => ({ value: g.id, label: `${'  '.repeat(g.depth)}${g.name}`, search: g.name }))}
                  value={adding.id} placeholder="Add a group…" onChange={e => setAdding(a => ({ ...a, id: e.target.value === '' ? '' : Number(e.target.value) }))} />
              )}
            </div>
            <Button variant="secondary" onClick={addRow} disabled={adding.id === ''}><Plus size={14} /> Add row</Button>
            <Button onClick={saveRows} disabled={!changed || busy}>Save rows</Button>
          </div>
        )}
        <KeyBar bindings={keys} />

        {view && (
          <div className="mt-5 grid gap-4 md:grid-cols-2">
            <div>
              <div className="mb-1 text-[10px] font-bold uppercase tracking-wide text-[#86868B]">History</div>
              <ol className="space-y-1 text-xs text-slate-600">
                {view.history.map(h => (
                  <li key={h.id}><span className="font-semibold text-[#1D1D1F]">{h.action.replace('_', ' ')}</span> · {h.user_name} · {gaDateText(String(h.at).slice(0, 10))}{h.reason ? ` — ${h.reason}` : ''}</li>
                ))}
              </ol>
            </div>
            <RecordPanel book={book} entity="budget" entityId={id} />
          </div>
        )}
      </div>
      <ActionRail bindings={keys} title="Budget" />

      {move === 'reject' && <RejectBudget onClose={() => setMove(null)} onSend={reason => act('reject', { reason }, 'Sent back to draft')} />}
      <ConfirmDialog open={move === 'archive'} onClose={() => setMove(null)} onConfirm={() => act('archive', {}, 'Budget archived')}
        title={`Archive ${budget?.name ?? 'this budget'}?`} message="It stays in the list, kept as it is, and no longer counts as the year's budget." confirmLabel="Archive" />
      <ConfirmDialog open={move === 'revise'} onClose={() => setMove(null)}
        onConfirm={async () => { const made = await act('revise', {}, 'A new version is made, as a draft'); if (made?.budget) onOpen(made.budget.id); }}
        title="Make a new version?" message="A new draft version is made with the same rows. This version stays in force until the new one is approved." confirmLabel="Make version" />
      <ConfirmDialog open={leaving} onClose={() => setLeaving(false)} onConfirm={() => { setLeaving(false); onBack(); }} danger
        title="Leave without saving?" message="The rows changed here have not been saved, and will be lost." confirmLabel="Leave and lose them" />
      {copying && (
        <CopyActuals book={book} budget={budget} dimensions={dimsRead.data?.dimensions ?? []} onClose={() => setCopying(false)}
          onCopied={async () => { setCopying(false); await read.reload(); }} />
      )}
    </div>
  );
}

function RejectBudget({ onClose, onSend }) {
  const [reason, setReason] = useState('');
  return (
    <Modal open onClose={onClose} title="Send the budget back"
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={() => onSend(reason)} disabled={!reason.trim()}>Send back</Button></>}>
      <Field label="Why" required hint="It goes to whoever keeps the budget">
        <Textarea autoFocus value={reason} maxLength={500} onChange={e => setReason(e.target.value)} />
      </Field>
    </Modal>
  );
}

function CopyActuals({ book, budget, dimensions, onClose, onCopied }) {
  const toast = useToast();
  const { problems, attempt } = useFormWrite();
  const years = usePlanningRead(`/general-accounting/books/${book.id}/years`).data?.years ?? [];
  const before = years.filter(y => budget && y.start_date < (years.find(x => x.id === budget.year_id)?.start_date ?? '9999')).reverse();
  const [form, setForm] = useState({ from_year_id: '', dimension_id: '', uplift: '0', replace: false });
  const set = patch => setForm(f => ({ ...f, ...patch }));
  const save = async () => {
    const uplift = Number(form.uplift || 0);
    let answer = null;
    const ok = await attempt(async () => {
      answer = await api.post(`/general-accounting/budgets/${budget.id}/copy-actuals`, {
        from_year_id: form.from_year_id === '' ? undefined : form.from_year_id, dimension_id: form.dimension_id === '' ? undefined : form.dimension_id,
        uplift_pct: Number.isInteger(uplift) ? uplift : form.uplift, replace: form.replace,
      });
    });
    if (!ok) return;
    toast.success(`Copied ${answer.copied.from_year}: ${answer.copied.rows_added} ${answer.copied.rows_added === 1 ? 'row' : 'rows'} added`);
    await onCopied();
  };
  return (
    <Modal open onClose={onClose} title="Copy last year's actuals"
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={save}><Copy size={14} /> Copy</Button></>}>
      <div className="space-y-3" onKeyDown={keepListEsc}>
        <p className="text-xs text-slate-500">Each income and expense ledger's posted figures of the year, month by month, become rows of this draft. A month that ran below nil is budgeted at nil.</p>
        <Field label="From the year">
          <Select options={before.map(y => ({ value: y.id, label: y.label }))} value={form.from_year_id} placeholder="The year before"
            onChange={e => set({ from_year_id: e.target.value === '' ? '' : Number(e.target.value) })} />
          <FieldError>{problems.from_year_id}</FieldError>
        </Field>
        <Field label="By dimension too">
          <Select options={dimensions.map(d => ({ value: d.id, label: d.name }))} value={form.dimension_id} placeholder="By ledger only"
            onChange={e => set({ dimension_id: e.target.value === '' ? '' : Number(e.target.value) })} />
          <FieldError>{problems.dimension_id}</FieldError>
        </Field>
        <Field label="Uplift %" hint="A whole percentage, -90 to +500: 10 adds a tenth">
          <Input value={form.uplift} inputMode="numeric" className="w-28 text-right" onChange={e => set({ uplift: e.target.value })} />
          <FieldError>{problems.uplift_pct}</FieldError>
        </Field>
        <Checkbox label="Replace the rows the budget has (otherwise only the missing rows are added)" checked={form.replace} onChange={e => set({ replace: e.target.checked })} />
        <FieldError>{problems.form}</FieldError>
      </div>
    </Modal>
  );
}
