// General Accounting — the switch from Tally (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.11, §10.4; plan
// docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 11), in Setup › Numbering. An Admin sets, together, the first of the month from
// which General Accounting issues the book's sales invoices, credit notes and debit notes, and the three series of that year: sales in
// Tally's text from one past Tally's last invoice, and the notes' own series. PUT /general-accounting/numbering-switch; the server checks
// each series as Setup › Numbering does and saves all or nothing.
import { useState } from 'react';
import { api } from '../../../api.js';
import { Button, Field, Input, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaSeriesNumber } from '../../../lib/general-accounting/core.js';

const TYPES = Object.freeze([
  { key: 'sales', label: 'Sales invoices', hint: "Tally's text, from one past Tally's last invoice" },
  { key: 'credit_note', label: 'Credit notes', hint: "General Accounting's own series, with a prefix" },
  { key: 'debit_note', label: 'Debit notes', hint: "General Accounting's own series, with a prefix" },
]);
const firstOfNextMonth = () => {
  const d = new Date();
  return `${d.getMonth() === 11 ? d.getFullYear() + 1 : d.getFullYear()}-${String(((d.getMonth() + 1) % 12) + 1).padStart(2, '0')}`;
};
// '2026-27' → '26-27': the year part of Tally's usual invoice text.
const yy = label => (typeof label === 'string' && /^\d{4}-\d{2}$/.test(label) ? `${label.slice(2, 4)}-${label.slice(5)}` : '');

export default function SwitchFromTally({ book, view, onClose, onSaved }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const year = view?.year ?? null;
  const start = (type, prefix) => {
    const s = view?.series?.[type];
    return s ? { prefix: s.prefix, suffix: s.suffix, width: String(s.width), start_no: String(s.start_no) } : { prefix, suffix: '', width: '4', start_no: '1' };
  };
  const [month, setMonth] = useState(view?.date ? view.date.slice(0, 7) : firstOfNextMonth());
  const [series, setSeries] = useState(() => ({
    sales: start('sales', `${book.code}/${yy(year?.label)}/`), credit_note: start('credit_note', `${book.code}/CN/${yy(year?.label)}/`),
    debit_note: start('debit_note', `${book.code}/DN/${yy(year?.label)}/`),
  }));
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const set = (type, patch) => setSeries(s => ({ ...s, [type]: { ...s[type], ...patch } }));
  const save = async () => {
    setSaving(true);
    try {
      const body = { book_id: book.id, date: `${month}-01`, reason };
      for (const t of TYPES) {
        const s = series[t.key];
        body[t.key] = { prefix: s.prefix, suffix: s.suffix, width: Number(s.width), start_no: Number(s.start_no) };
      }
      const done = await api.put('/general-accounting/numbering-switch', body);
      toast.success(`From ${body.date}, General Accounting issues this book's invoices and notes: next sales invoice ${done.next_numbers?.sales ?? ''}.`);
      for (const w of done.warnings ?? []) toast.info(w.message);
      await onSaved();
    } catch (e) { noAnswer(e); } finally { setSaving(false); }
  };
  useGaHotkeys([{ key: 'Ctrl+S', label: 'Make the switch', inInputs: true, run: save, when: () => !saving && Boolean(reason.trim()) }], { scope: 'Switch from Tally' });

  return (
    <Modal open onClose={onClose} title="Switch from Tally" subtitle={year ? `Financial year ${year.label}` : null} size="lg"
      footer={(
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button onClick={save} disabled={saving || !reason.trim()}>{saving ? 'Saving…' : 'Make the switch'}</Button>
        </div>
      )}>
      <div className="space-y-4 text-sm">
        <p className="text-[#515154]">
          From this date General Accounting issues the book&apos;s sales invoices, credit notes and debit notes, and Tally issues none. That
          month&apos;s GSTR-1 comes wholly from General Accounting.
        </p>
        <Field label="General Accounting issues invoices from the first of" className="w-64">
          <Input type="month" value={month} onChange={e => setMonth(e.target.value)} autoFocus />
        </Field>
        <div className="space-y-3">
          {TYPES.map(t => {
            const s = series[t.key];
            const first = Number(s.width) > 0 && Number(s.start_no) > 0 ? gaSeriesNumber({ prefix: s.prefix, suffix: s.suffix, width: Number(s.width) }, Number(s.start_no)) : '—';
            return (
              <div key={t.key} className="rounded-xl border border-[#1D1D1F]/[0.08] px-3 py-2">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="font-semibold text-[#1D1D1F]">{t.label}</span>
                  <span className="text-xs text-[#86868B]">{t.hint}</span>
                </div>
                <div className="mt-2 grid grid-cols-4 gap-2">
                  <Field label="Prefix"><Input value={s.prefix} onChange={e => set(t.key, { prefix: e.target.value })} /></Field>
                  <Field label="Suffix"><Input value={s.suffix} onChange={e => set(t.key, { suffix: e.target.value })} /></Field>
                  <Field label="Digits"><Input inputMode="numeric" value={s.width} onChange={e => set(t.key, { width: e.target.value })} /></Field>
                  <Field label="First number"><Input inputMode="numeric" value={s.start_no} onChange={e => set(t.key, { start_no: e.target.value })} /></Field>
                </div>
                <div className="mt-1 text-xs text-[#6E6E73]">
                  First number <span className="font-mono">{first}</span>
                  {t.key === 'sales' && view?.top?.sales ? <> · the highest number of this text in the books is {view.top.sales}</> : null}
                </div>
              </div>
            );
          })}
        </div>
        <p className="text-xs text-[#6E6E73]">Count Tally&apos;s cancelled invoices too: the first number is one past Tally&apos;s last invoice.</p>
        <Field label="Why">
          <Textarea rows={2} value={reason} onChange={e => setReason(e.target.value)} placeholder="Kept in the activity log" />
        </Field>
      </div>
    </Modal>
  );
}
