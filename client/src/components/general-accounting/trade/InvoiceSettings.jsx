// InvoiceSettings: the Invoicing masters page's Invoice settings tab (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md
// §8.10; plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 21). Props: { book, canEdit }.
//
// What every invoice prints beneath its lines: the bank details as the book wants them printed (free text, at most 1,000 characters), the
// terms and the declaration. GET /general-accounting/arap/settings?book, saved through PUT /general-accounting/arap/settings with these three
// fields alone (a field left out keeps what is saved; the save is audited). The date the book switched to its own invoicing is not one of
// them: it is set by the switch itself (Setup › Numbering), never here.
import { useEffect, useState } from 'react';
import { api } from '../../../api.js';
import { Button, Field, Textarea, useToast } from '../../ui.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { ArapSection } from '../arap/ArapParts.jsx';

const BANK_NOTE = "Printed on every invoice. General Accounting's bank accounts still keep only the last four digits.";
const FIELDS = Object.freeze([
  ['bank_details_printed', 'Bank details as printed', 1000, BANK_NOTE, 'Bank, branch, account number, IFSC — as the customer should see them'],
  ['invoice_terms', 'Terms', 2000, 'Printed under the lines of every invoice.', 'Payment within 30 days…'],
  ['invoice_declaration', 'Declaration', 2000, 'Printed above the signature.', 'We declare that this invoice shows the actual price of the goods described…'],
]);
const formOf = s => Object.fromEntries(FIELDS.map(([key]) => [key, s?.[key] ?? '']));

export default function InvoiceSettings({ book, canEdit }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const [saved, setSaved] = useState(null);         // the form as last read or saved
  const [form, setForm] = useState(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const take = settings => { const f = formOf(settings); setSaved(f); setForm(f); };
  useEffect(() => {
    let live = true;
    api.get(`/general-accounting/arap/settings?${new URLSearchParams({ book: String(book.id) })}`)
      .then(a => { if (live) take(a.settings); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [book.id]);
  if (failed) return <p className="py-10 text-center text-sm text-slate-500">The invoice settings could not be read.</p>;
  if (!form) return <p className="py-10 text-center text-sm text-slate-400">Reading the invoice settings…</p>;
  const dirty = FIELDS.some(([key]) => form[key] !== saved[key]);
  const save = async () => {
    setBusy(true);
    try {
      const body = { book_id: book.id };
      for (const [key] of FIELDS) if (form[key] !== saved[key]) body[key] = form[key];
      const { settings } = await api.put('/general-accounting/arap/settings', body);
      take(settings);
      toast.success('Invoice settings saved');
    } catch (e) { noAnswer(e); } finally { setBusy(false); }
  };
  return (
    <ArapSection title="Printed on every invoice">
      <div className="grid max-w-3xl gap-4">
        {FIELDS.map(([key, label, max, hint, placeholder]) => (
          <Field key={key} label={label} hint={`${hint} ${form[key].length}/${max.toLocaleString('en-IN')}`}>
            <Textarea rows={key === 'bank_details_printed' ? 4 : 3} maxLength={max} value={form[key]} disabled={!canEdit} placeholder={placeholder}
              onChange={e => { const v = e.target.value; setForm(f => ({ ...f, [key]: v })); }} />
          </Field>
        ))}
        {canEdit && (
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setForm(saved)} disabled={!dirty || busy}>Undo the changes</Button>
            <Button onClick={save} disabled={!dirty || busy}>{busy ? 'Saving…' : 'Save'}</Button>
          </div>
        )}
      </div>
    </ArapSection>
  );
}
