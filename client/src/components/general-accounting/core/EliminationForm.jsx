// A manual elimination adjustment of the consolidated view (master design row C1), in a modal: a title, the period it belongs to, and
// balanced lines, each on a ledger of one of the books in the view. It is shown in every consolidated view whose period holds its own,
// in the Eliminations column, and posted to NO book. Props: { view, onClose, onSaved }.
//
// POST /general-accounting/consolidation/adjustments. The server refuses a line on a book this login may not enter in (403), a ledger
// that is not its book's (409), and lines that do not balance (400); the form checks the balance as you type (core.js gaAdjustmentCheck,
// the server's own check). Keys: Ctrl+A accepts, Alt+N adds a line, Esc quits.
import { useEffect, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, Field, Input, SearchableSelect, Select, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import { FieldError } from '../SetupParts.jsx';
import useFormWrite from '../useFormWrite.js';
import KeyBar from '../shell/KeyBar.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaFormatINR, gaToPaiseTyped } from '../../../lib/general-accounting/money.js';
import { gaAdjustmentCheck } from '../../../lib/general-accounting/core.js';

const blank = bookId => ({ book_id: bookId == null ? '' : String(bookId), ledger_id: '', debit: '', credit: '', narration: '' });
const paiseOf = text => { if (!String(text).trim()) return 0; try { return gaToPaiseTyped(text); } catch { return null; } };

export default function EliminationForm({ view, onClose, onSaved }) {
  const toast = useToast();
  const { problems, attempt } = useFormWrite();
  const [ledgers, setLedgers] = useState({});        // book id -> its ledgers
  const [form, setForm] = useState(() => ({
    title: '', period_from: view.from, period_to: view.to, notes: '',
    lines: [blank(view.books[1]?.id ?? view.books[0]?.id), blank(view.books[0]?.id)],
  }));
  useEffect(() => {
    let live = true;
    Promise.all(view.books.map(b => api.get(`/general-accounting/books/${b.id}/ledgers`).then(a => [b.id, a.ledgers]).catch(() => [b.id, []])))
      .then(pairs => { if (live) setLedgers(Object.fromEntries(pairs)); });
    return () => { live = false; };
  }, [view.books]);

  const set = patch => setForm(f => ({ ...f, ...patch }));
  const setLine = (i, patch) => setForm(f => ({ ...f, lines: f.lines.map((l, j) => (j === i ? { ...l, ...patch } : l)) }));
  const addLine = () => setForm(f => ({ ...f, lines: [...f.lines, blank(f.lines[f.lines.length - 1]?.book_id || view.books[0]?.id)] }));
  const dropLine = i => setForm(f => ({ ...f, lines: f.lines.length > 2 ? f.lines.filter((_, j) => j !== i) : f.lines }));

  const typed = form.lines.map(l => ({ book_id: l.book_id === '' ? null : Number(l.book_id), ledger_id: l.ledger_id === '' ? null : Number(l.ledger_id),
    debit_paise: paiseOf(l.debit), credit_paise: paiseOf(l.credit), narration: l.narration }));
  const badAmount = typed.findIndex(l => l.debit_paise == null || l.credit_paise == null);
  const checked = badAmount >= 0 ? null : gaAdjustmentCheck(typed);
  const dr = checked?.debit_paise ?? 0;
  const cr = checked?.credit_paise ?? 0;
  const ready = Boolean(form.title.trim()) && checked && checked.problems.length === 0 && form.period_from <= form.period_to;

  const save = async () => {
    if (!ready) return;
    const ok = await attempt(() => api.post('/general-accounting/consolidation/adjustments', {
      title: form.title, period_from: form.period_from, period_to: form.period_to, notes: form.notes, lines: checked.lines,
    }));
    if (!ok) return;
    toast.success('Adjustment made. It is in the Eliminations column, and posted to no book.');
    await onSaved();
  };
  const keys = [
    { key: 'Ctrl+A', label: 'Accept', bar: true, inInputs: true, when: () => ready, run: () => { save(); } },
    { key: 'Alt+N', label: 'New line', bar: true, inInputs: true, run: addLine },
    { key: 'Esc', label: 'Quit', bar: true, inInputs: true, when: () => !document.querySelector('[data-ci-overlay].glass'), run: onClose },
  ];
  useGaHotkeys(keys, { scope: 'Elimination' });

  return (
    <Modal open onClose={onClose} wide title="An elimination adjustment"
      footer={<>
        <div className="mr-auto"><KeyBar bindings={keys} sticky={false} /></div>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={save} disabled={!ready}>Make adjustment</Button>
      </>}>
      <div className="space-y-3">
        <p className="text-xs text-[#6E6E73]">Entered by hand for the consolidated view: shown in its Eliminations column and posted to no book. Never changed: void it and make it again.</p>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem_10rem]">
          <Field label="Title" required>
            <Input autoFocus value={form.title} maxLength={200} placeholder="Inter-company sales, 2026-27" onChange={e => set({ title: e.target.value })} />
            <FieldError>{problems.title}</FieldError>
          </Field>
          <Field label="Period from"><Input type="date" value={form.period_from} onChange={e => set({ period_from: e.target.value })} /><FieldError>{problems.period_from}</FieldError></Field>
          <Field label="Period to"><Input type="date" value={form.period_to} onChange={e => set({ period_to: e.target.value })} /><FieldError>{problems.period_to}</FieldError></Field>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-sm">
            <thead>
              <tr className="text-left text-[10px] font-bold uppercase tracking-wide text-[#86868B]">
                <th className="w-28 pb-1">Book</th><th className="pb-1">Ledger</th><th className="w-32 pb-1 text-right">Debit</th><th className="w-32 pb-1 text-right">Credit</th><th className="pb-1">Narration</th><th className="w-8" />
              </tr>
            </thead>
            <tbody>
              {form.lines.map((l, i) => (
                <tr key={i} className="align-top">
                  <td className="py-1 pr-2">
                    <Select value={l.book_id} onChange={e => setLine(i, { book_id: e.target.value, ledger_id: '' })}
                      options={view.books.map(b => ({ value: String(b.id), label: b.code }))} />
                  </td>
                  <td className="py-1 pr-2">
                    <SearchableSelect value={l.ledger_id} placeholder="Ledger…" onChange={e => setLine(i, { ledger_id: e.target.value })}
                      options={(ledgers[l.book_id] ?? []).map(x => ({ value: String(x.id), label: x.name }))} />
                    <FieldError>{problems[`lines[${i}].ledger_id`] || problems[`lines[${i}].book_id`]}</FieldError>
                  </td>
                  <td className="py-1 pr-2"><Input value={l.debit} inputMode="decimal" className="text-right tabular-nums" onChange={e => setLine(i, { debit: e.target.value })} /></td>
                  <td className="py-1 pr-2"><Input value={l.credit} inputMode="decimal" className="text-right tabular-nums" onChange={e => setLine(i, { credit: e.target.value })} /></td>
                  <td className="py-1 pr-2"><Input value={l.narration} maxLength={500} onChange={e => setLine(i, { narration: e.target.value })} /></td>
                  <td className="py-1">
                    <button type="button" aria-label={`Remove line ${i + 1}`} disabled={form.lines.length <= 2} onClick={() => dropLine(i)}
                      className="mt-2 text-[#86868B] hover:text-red-600 disabled:opacity-30"><Trash2 size={14} /></button>
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="font-semibold">
                <td colSpan={2} className="pt-2">
                  <Button size="sm" variant="secondary" onClick={addLine}><Plus size={14} /> Line</Button>
                </td>
                <td className="pt-2 text-right tabular-nums">{gaFormatINR(dr)}</td>
                <td className="pt-2 text-right tabular-nums">{gaFormatINR(cr)}</td>
                <td colSpan={2} className={`pt-2 text-xs ${dr === cr ? 'text-emerald-700' : 'text-amber-700'}`}>
                  {badAmount >= 0 ? `Line ${badAmount + 1}: an amount in rupees, at most two decimals.` : dr === cr ? (dr ? 'Balanced' : '') : `Difference ${gaFormatINR(Math.abs(dr - cr))}`}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
        {checked && checked.problems.length > 0 && (dr > 0 || cr > 0) && <p className="text-xs text-amber-700">{checked.problems[0].message}</p>}
        <Field label="Notes" hint="Optional"><Textarea value={form.notes} maxLength={2000} onChange={e => set({ notes: e.target.value })} /></Field>
        <FieldError>{problems.lines || problems.form}</FieldError>
      </div>
    </Modal>
  );
}
