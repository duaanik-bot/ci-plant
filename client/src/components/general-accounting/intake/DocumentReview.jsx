// One document of the inbox, reviewed into a draft (design 2026-11-20 §8.8; master design §8): the file beside what was read from it —
// each field with how sure the reading is and the line it came from — and the draft it becomes: a purchase bill (a supplier's
// invoice), an expense bill, or a receipt, built as it is typed by the receivables and payables slice's own builder (POST
// …/intake/documents/:id/preview shows its lines, tax rows, totals, warnings and problems, and what in the books looks like this
// document). Saving makes a DRAFT (POST …/draft) and links the document to it; the inbox never posts — the draft is submitted the
// normal way, from Vouchers.
//
// Keys, as TallyPrime's "Review Imported Transactions" (Docs by Ira) has them, on the bar and the rail: Ctrl+F autofill from the
// document, F10 save the voucher (a draft here), Alt+I view the file, Ctrl+S the potential duplicates, F8 set the ledger, F9 set the
// dates, F7 refresh (read the document again); Ctrl+A accepts as F10 does; Alt+X rejects (Tally's cancel); Ctrl+O the related records;
// Esc goes back (asking first when the form holds changes).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, ExternalLink, FileText } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, Checkbox, ConfirmDialog, Field, Input, PageHeader, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import LedgerPicker, { useBookLedgers } from '../LedgerPicker.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import useReport from '../useReport.js';
import ActionRail from '../shell/ActionRail.jsx';
import Drawer from '../shell/Drawer.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import RelatedDrawer, { useGaRelated } from '../shell/RelatedDrawer.jsx';
import { useGaCrumb } from '../shell/ModuleHeader.jsx';
import { useGaShell } from '../shell/context.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaToPaiseTyped } from '../../../lib/general-accounting/money.js';
import { gaAmountText, gaNewSaveKey } from '../../../lib/general-accounting/voucher.js';
import { gaDocKindLabel, gaDocPreview } from '../../../lib/general-accounting/collab.js';
import { GA_INTAKE_FIELDS, gaIntakeFormFrom } from '../../../lib/general-accounting/intake.js';
import { gaReadInBrowser } from './extract.js';
import { Confidence, DocStatus, LinkText, Money, NotConnected, dayText, gaIntakeBlob, gaScreenKeys, selectCls } from './parts.jsx';

const KINDS = Object.freeze([
  { key: 'purchase', label: 'Purchase bill', hint: "a supplier's tax invoice" },
  { key: 'expense', label: 'Expense bill', hint: 'freight, repairs, services' },
  { key: 'receipt', label: 'Receipt', hint: "a customer's payment" },
]);
const KIND_OF_DOC = Object.freeze({ invoice: 'purchase', bill: 'expense', receipt: 'receipt' });
const paiseOrNull = text => {
  if (text == null || String(text).trim() === '') return null;
  try { return gaToPaiseTyped(text); } catch { return undefined; }
};
const textOfPaise = p => (Number.isSafeInteger(p) ? gaAmountText(p) : '');

// The form from what was read (gaIntakeFormFrom), in the text the inputs hold.
function formFrom(fields, { kind, parties, today }) {
  const f = gaIntakeFormFrom(fields ?? {}, { kind, parties, today });
  return {
    kind, party_ledger_id: f.party_ledger_id, party_how: f.party_how, date: f.date || today, bill_no: f.bill_no, bill_date: f.bill_date,
    due_date: f.due_date, ledger_id: null, hsn_sac: f.hsn_sac, taxable_text: textOfPaise(f.taxable_paise), gst_rate_text: f.gst_rate == null ? '' : String(f.gst_rate),
    rate_confirmed: false, itc: 'eligible', reverse_charge: false, place_of_supply: f.place_of_supply, narration: f.narration,
    tds_apply: false, tds_rule_id: '', bank_ledger_id: null, amount_text: textOfPaise(f.amount_paise), total_text: textOfPaise(f.total_paise),
    settlement: 'on_account',
  };
}

// The body of …/preview and …/draft from the form.
function bodyOf(form, fields) {
  const v = value => fields?.[value]?.value ?? null;
  return {
    kind: form.kind, party_ledger_id: form.party_ledger_id, date: form.date || null, bill_no: form.bill_no || null, bill_date: form.bill_date || null,
    due_date: form.due_date || null, narration: form.narration || null, party_gstin: v('party_gstin'), party_name: v('party_name'),
    total_paise: paiseOrNull(form.total_text) ?? null,
    ...(form.kind === 'receipt'
      ? { bank_ledger_id: form.bank_ledger_id, amount_paise: paiseOrNull(form.amount_text) ?? null, settlement: form.settlement }
      : {
        ledger_id: form.ledger_id, hsn_sac: form.hsn_sac || null, taxable_paise: paiseOrNull(form.taxable_text) ?? null,
        gst_rate: form.gst_rate_text === '' ? null : Number(form.gst_rate_text), rate_confirmed: form.rate_confirmed, itc: form.itc,
        reverse_charge: form.reverse_charge, place_of_supply: form.place_of_supply || null,
        tds: form.tds_apply ? { apply: true, rule_id: form.tds_rule_id ? Number(form.tds_rule_id) : null } : { apply: false },
      }),
  };
}

function FilePane({ doc, url, failed, tall = false }) {
  const look = gaDocPreview(doc.mime);
  if (failed) return <p className="py-10 text-center text-sm text-red-600">{failed}</p>;
  if (!url) return <p className="py-10 text-center text-sm text-[#86868B]">Loading the file…</p>;
  if (look === 'image') return <img src={url} alt={doc.file_name} className={`mx-auto ${tall ? 'max-h-[85vh]' : 'max-h-[70vh]'} rounded-lg object-contain`} />;
  if (look === 'pdf') return <iframe title={doc.file_name} src={url} className={`${tall ? 'h-[85vh]' : 'h-[70vh]'} w-full rounded-lg border border-slate-200 bg-white`} />;
  return <p className="py-10 text-center text-sm text-[#86868B]">This kind of file is not drawn here: download it from the record.</p>;
}

// What was read: each field, its value, how sure, and the line it came from.
function ReadPanel({ extracted }) {
  if (!extracted) {
    return <p className="text-sm text-[#86868B]">Not read yet. Press F7 to read it on this computer.</p>;
  }
  const shown = v => (typeof v === 'number' && Number.isSafeInteger(v) && v > 999 ? <Money paise={v} /> : String(v));
  return (
    <div className="space-y-1">
      <p className="mb-2 text-xs text-[#6E6E73]">Read by {extracted.engine === 'ocr' ? 'OCR (Tesseract)' : 'the PDF\'s text (pdf.js)'} on {dayText(extracted.read_at)}{extracted.read_by ? ` by ${extracted.read_by}` : ''}.</p>
      <table className="w-full text-sm">
        <tbody>
          {GA_INTAKE_FIELDS.map(f => {
            const field = extracted.fields?.[f.key];
            const isMoney = f.kind === 'paise';
            return (
              <tr key={f.key} className="border-t border-[#1D1D1F]/[0.05] align-top">
                <td className="w-32 py-1.5 pr-2 text-xs font-medium text-[#6E6E73]">{f.label}</td>
                <td className="py-1.5 pr-2 font-semibold text-[#1D1D1F]">
                  {field ? (isMoney ? <Money paise={field.value} /> : shown(field.value)) : <span className="font-normal text-[#86868B]">not found</span>}
                  {field?.snippet && <div className="mt-0.5 text-[11px] font-normal text-[#86868B]" title={field.how ?? ''}>p.{field.page ?? '?'}: “{field.snippet}”</div>}
                  {field?.note && <div className="mt-0.5 text-[11px] font-normal text-red-600">{field.note}</div>}
                </td>
                <td className="w-24 py-1.5 text-right">{field && <Confidence value={field.confidence} />}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {(extracted.warnings ?? []).map(w => <p key={w} className="mt-2 flex gap-1.5 text-xs text-amber-700"><AlertTriangle size={13} className="mt-0.5 shrink-0" />{w}</p>)}
    </div>
  );
}

// The draft as it will be: S2's build of the form.
function PreviewPanel({ answer, docTotal, busy }) {
  const p = answer?.preview;
  if (!p) return <p className="text-sm text-[#86868B]">{busy ? 'Building…' : 'Fill in the party, the ledger and the amounts to see the draft.'}</p>;
  const total = p.totals?.invoice_total_paise ?? p.totals?.amount_paise ?? p.debit_paise;
  const differs = docTotal != null && total != null && docTotal !== total;
  return (
    <div className="space-y-3">
      <table className="w-full text-sm">
        <thead><tr className="text-left text-[11px] uppercase tracking-wide text-[#86868B]"><th className="py-1">Ledger</th><th className="py-1 text-right">Dr</th><th className="py-1 text-right">Cr</th></tr></thead>
        <tbody>
          {p.lines.map(l => (
            <tr key={l.line_no} className="border-t border-[#1D1D1F]/[0.05]">
              <td className="py-1">{l.ledger_name ?? `Ledger ${l.ledger_id}`}{l.bill_ref && <span className="ml-1 text-[11px] text-[#86868B]">New Ref {l.bill_ref}</span>}</td>
              <td className="py-1 text-right">{l.debit_paise ? <Money paise={l.debit_paise} /> : ''}</td>
              <td className="py-1 text-right">{l.credit_paise ? <Money paise={l.credit_paise} /> : ''}</td>
            </tr>
          ))}
          <tr className="border-t border-[#1D1D1F]/[0.15] font-semibold"><td className="py-1">Total</td><td className="py-1 text-right"><Money paise={p.debit_paise} /></td><td className="py-1 text-right"><Money paise={p.credit_paise} /></td></tr>
        </tbody>
      </table>
      {(p.taxes ?? []).filter(t => t.tax_kind === 'gst').map(t => (
        <p key={`${t.line_no}-${t.rate}`} className="text-xs text-[#6E6E73]">GST {t.rate}% on <Money paise={t.taxable_value_paise} />: {t.igst_paise ? <>IGST <Money paise={t.igst_paise} /></> : <>CGST <Money paise={t.cgst_paise} /> + SGST <Money paise={t.sgst_paise} /></>}
          {t.hsn_sac ? ` · HSN ${t.hsn_sac}` : ''}{t.itc_eligibility ? ` · ITC ${t.itc_eligibility}` : ''}</p>
      ))}
      {differs
        ? <p className="flex gap-1.5 text-sm font-medium text-amber-700"><AlertTriangle size={15} className="mt-0.5 shrink-0" />The document says <Money paise={docTotal} />; the draft comes to <Money paise={total} />.</p>
        : docTotal != null && <p className="flex gap-1.5 text-sm font-medium text-[#19813A]"><CheckCircle2 size={15} className="mt-0.5 shrink-0" />Matches the document's total, <Money paise={docTotal} />.</p>}
      {(p.problems ?? []).map(x => <p key={x.message} className="text-sm text-red-600">{x.message}</p>)}
      {(p.warnings ?? []).map(x => <p key={x.message} className="text-xs text-amber-700">{x.message}</p>)}
    </div>
  );
}

export default function DocumentReview({ book, can, id, onBack, onOpen }) {
  const toast = useToast();
  const shell = useGaShell();
  const { date: today } = useGaPeriod();
  const view = useReport(`/general-accounting/intake/documents/${id}`);
  const ctxRead = useReport(`/general-accounting/arap/context?book=${book.id}`);
  const ledgers = useBookLedgers(book.id);
  const related = useGaRelated();
  const data = view.data;
  const doc = data?.document ?? null;
  const ctx = ctxRead.data;
  useGaCrumb(doc ? doc.file_name : 'Document');

  const [form, setForm] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [answer, setAnswer] = useState(null);
  const [building, setBuilding] = useState(false);
  const [fileUrl, setFileUrl] = useState(null);
  const [fileFailed, setFileFailed] = useState('');
  const [bigFile, setBigFile] = useState(false);
  const [dupOpen, setDupOpen] = useState(false);
  const [confirm, setConfirm] = useState(null);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const [leaving, setLeaving] = useState(false);
  const [reading, setReading] = useState(false);
  const [made, setMade] = useState(null);
  const saveKey = useRef(gaNewSaveKey());
  const dateRef = useRef(null);
  const ledgerBox = useRef(null);
  const mayEnter = can('enter');
  const statement = doc?.kind === 'bank_statement';
  const drafted = Boolean(data?.voucher && data.voucher.status !== 'discarded' && !data.voucher.reversed);
  const fields = doc?.extracted?.fields ?? null;
  const parties = useMemo(() => (ctx?.parties ?? []), [ctx]);
  const docTotal = fields?.total_paise?.value ?? null;

  // The file, once.
  useEffect(() => {
    let live = true;
    let made = null;
    setFileUrl(null); setFileFailed('');
    gaIntakeBlob(id).then(blob => { made = URL.createObjectURL(blob); if (live) setFileUrl(made); else URL.revokeObjectURL(made); },
      e => { if (live) setFileFailed(e.message); });
    return () => { live = false; if (made) URL.revokeObjectURL(made); };
  }, [id]);

  // The form starts from the reading (autofill), once the document and the book's parties are in.
  const autofill = useCallback((kind = form?.kind ?? KIND_OF_DOC[doc?.kind] ?? 'purchase') => {
    if (!doc) return;
    setForm(formFrom(fields, { kind, parties, today }));
    setDirty(false);
  }, [doc, fields, parties, today, form?.kind]);
  useEffect(() => { if (doc && ctx && !form) autofill(KIND_OF_DOC[doc.kind] ?? 'purchase'); }, [doc, ctx]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (key, value) => { setForm(f => ({ ...f, [key]: value })); setDirty(true); };

  // The draft as it would be, asked a moment after each change.
  useEffect(() => {
    if (!form || statement || drafted) return undefined;
    const ready = form.party_ledger_id && (form.kind === 'receipt' ? form.bank_ledger_id && paiseOrNull(form.amount_text) : form.ledger_id && paiseOrNull(form.taxable_text));
    if (!ready) { setAnswer(null); return undefined; }
    let live = true;
    setBuilding(true);
    const t = setTimeout(() => {
      api.post(`/general-accounting/intake/documents/${id}/preview`, bodyOf(form, fields))
        .then(a => { if (live) setAnswer(a); }, () => { if (live) setAnswer(null); })
        .finally(() => { if (live) setBuilding(false); });
    }, 350);
    return () => { live = false; clearTimeout(t); };
  }, [form, id, fields, statement, drafted]);

  const save = async ({ anyway = false } = {}) => {
    if (!form || !mayEnter || drafted || statement) return;
    if (!anyway && answer?.duplicates?.length) { setConfirm(answer.duplicates); return; }
    try {
      const done = await api.post(`/general-accounting/intake/documents/${id}/draft`, { ...bodyOf(form, fields), confirm_duplicates: anyway, client_key: saveKey.current });
      setMade(done);
      setDirty(false);
      toast.success(done.existing ? 'A draft was made from this document already' : 'Draft saved — submit it from Vouchers');
      view.reload();
    } catch (e) {
      if (e?.data?.code === 'GA_EXISTS' && Array.isArray(e.data.duplicates)) setConfirm(e.data.duplicates);
    }
  };

  const reread = async () => {
    if (!doc || reading || !mayEnter) return;
    setReading(true);
    try {
      const read = await gaReadInBrowser(await gaIntakeBlob(id), {
        mime: doc.mime, ownGstins: data?.book?.gstins ?? [], ownNames: data?.book?.names ?? [book.name], states: ctx?.states ?? null,
      });
      await api.put(`/general-accounting/intake/documents/${id}/extraction`, { engine: read.engine, pages: read.pages, text_chars: read.text_chars, fields: read.fields, warnings: read.warnings });
      toast.success('Read again');
      await view.reload();
      setForm(null);
    } catch (e) { toast.error(e.message); } finally { setReading(false); }
  };

  const reject = async () => {
    try {
      await api.post(`/general-accounting/intake/documents/${id}/reject`, { reason });
      setRejecting(false); setReason('');
      toast.success('Rejected: it stays in the inbox under Rejected');
      view.reload();
    } catch { /* api.js said why */ }
  };
  const restore = async () => { try { await api.post(`/general-accounting/intake/documents/${id}/restore`, {}); view.reload(); } catch { /* said */ } };
  const back = () => { if (dirty && !made) setLeaving(true); else onBack(); };
  // The first control that can take the focus: the ledger picker keeps a hidden input ahead of its search box, which cannot.
  const focusIn = ref => {
    const el = ref.current?.querySelector?.('input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])');
    (el ?? ref.current)?.focus?.();
  };

  const keys = [
    { key: 'Ctrl+F', label: 'Autofill', run: () => autofill(), inInputs: true, bar: true, when: () => Boolean(doc && !drafted && !statement) },
    { key: 'F10', label: 'Save draft', run: () => save(), inInputs: true, bar: true, when: () => mayEnter && !drafted && !statement && Boolean(answer?.preview && !answer.preview.problems?.length) },
    { key: 'Ctrl+A', label: 'Accept', run: () => save(), inInputs: true, when: () => mayEnter && !drafted && !statement && Boolean(answer?.preview && !answer.preview.problems?.length) },
    { key: 'Alt+I', label: 'View file', run: () => setBigFile(true), inInputs: true, bar: true },
    { key: 'Ctrl+S', label: 'Duplicates', run: () => setDupOpen(true), inInputs: true, bar: true },
    { key: 'F8', label: 'Set ledger', run: () => focusIn(ledgerBox), inInputs: true, rail: true, hint: 'the ledger the bill is booked to', when: () => !drafted && !statement },
    { key: 'F9', label: 'Set dates', run: () => focusIn(dateRef), inInputs: true, rail: true, when: () => !drafted && !statement },
    { key: 'F2', label: 'Date', run: () => focusIn(dateRef), inInputs: true, when: () => !drafted && !statement },
    { key: 'F7', label: 'Read again', run: reread, rail: true, when: () => mayEnter && !reading && /^(application\/pdf|image\/)/.test(doc?.mime ?? '') && doc?.status !== 'rejected' },
    { key: 'Alt+X', label: doc?.status === 'rejected' ? 'Restore' : 'Reject', run: () => (doc?.status === 'rejected' ? restore() : setRejecting(true)), rail: true, when: () => mayEnter && !drafted },
    related.binding,
    { key: 'Esc', label: 'Back', run: back, bar: true },
  ];
  useGaHotkeys(gaScreenKeys(keys), { scope: 'Document review' });

  if (!data) {
    return (
      <div>
        <LoadNotice failed={view.failed} shown={false} what="the document" onRetry={view.reload} />
        {!view.failed && <p className="py-12 text-center text-sm text-gray-400">Loading…</p>}
      </div>
    );
  }
  const partyLedgers = (ledgers.ledgers ?? []).filter(l => l.is_party);
  const itemLedgers = (ledgers.ledgers ?? []).filter(l => !l.is_party && !l.is_bank_cash);
  const bankLedgers = (ledgers.ledgers ?? []).filter(l => l.is_bank_cash);
  const relatedGroups = [
    { label: 'Records', items: [
      ...(data.voucher ? [{ label: `The draft: ${data.voucher.number || `#${data.voucher.id}`}`, hint: data.voucher.status, to: `vouchers/${data.voucher.id}` }] : []),
      ...(form?.party_ledger_id ? [{ label: 'The party\'s ledger', hint: 'statement this year', to: `reports/ledger?ledger=${form.party_ledger_id}` }] : []),
      ...data.links.filter(l => l.entity === 'voucher' && l.entity_id !== data.voucher?.id).map(l => ({ label: `Also attached to ${l.voucher_number ?? `voucher #${l.entity_id}`}`, to: `vouchers/${l.entity_id}` })),
    ] },
    { label: 'Looks like this', items: data.duplicates.map(d => (d.voucher
      ? { label: d.voucher.number || `A ${d.voucher.status} entry`, hint: d.message, to: `vouchers/${d.voucher.id}` }
      : { label: d.document.file_name, hint: d.message, onOpen: () => onOpen(d.document.id) })) },
  ];

  return (
    <div>
      <PageHeader title={doc.file_name}
        subtitle={`Inbox · ${gaDocKindLabel(doc.kind)} · uploaded ${dayText(doc.uploaded_at)} by ${doc.uploaded_by ?? 'someone'}`}
        actions={<div className="flex items-center gap-2"><DocStatus status={doc.status} /><NotConnected /><Button variant="secondary" onClick={back}>Back</Button></div>} />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_13rem]">
        <div className="min-w-0 space-y-4">
          {data.duplicates.length > 0 && (
            <button type="button" onClick={() => setDupOpen(true)} className="flex w-full items-start gap-2 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-left text-sm text-amber-800">
              <AlertTriangle size={16} className="mt-0.5 shrink-0" />
              <span><b>Possibly in the books already.</b> {data.duplicates[0].message}{data.duplicates.length > 1 ? ` And ${data.duplicates.length - 1} more.` : ''} (Ctrl+S)</span>
            </button>
          )}
          <div className="grid gap-4 xl:grid-cols-2">
            <section className="ci-form-panel">
              <div className="ci-form-panel-title"><span className="flex items-center gap-2"><FileText size={14} /> The file</span>
                <Button size="sm" variant="ghost" onClick={() => setBigFile(true)}>View (Alt+I)</Button></div>
              <FilePane doc={doc} url={fileUrl} failed={fileFailed} />
            </section>
            <div className="space-y-4">
              <section className="ci-form-panel">
                <div className="ci-form-panel-title"><span>Read from the document</span>
                  {mayEnter && /^(application\/pdf|image\/)/.test(doc.mime) && <Button size="sm" variant="ghost" onClick={reread} disabled={reading}>{reading ? 'Reading…' : 'Read again (F7)'}</Button>}</div>
                <ReadPanel extracted={doc.extracted} />
              </section>
              {statement && (
                <section className="ci-form-panel">
                  <p className="text-sm text-[#1D1D1F]">A bank statement is imported in Banking, line by line, and matched to the books there.</p>
                  <Button className="mt-3" onClick={() => shell.open(`banking/statements?document=${doc.id}`)}><ExternalLink size={14} /> Open Banking › Statements</Button>
                </section>
              )}
              {drafted && (
                <section className="ci-form-panel">
                  <div className="flex items-start gap-2">
                    <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-[#19813A]" />
                    <div className="text-sm">
                      <p className="font-semibold">Made into {data.voucher.number ? data.voucher.number : `a ${data.voucher.status} entry`}{doc.review?.reviewed_by ? ` by ${doc.review.reviewed_by}` : ''}.</p>
                      <p className="text-[#6E6E73]">The inbox never posts: the entry is submitted, approved and posted from Vouchers.</p>
                      <div className="mt-2 flex gap-2">
                        <Button size="sm" onClick={() => shell.open(`vouchers/${data.voucher.id}`)}>Open the entry</Button>
                        <Button size="sm" variant="secondary" onClick={onBack}>Next document</Button>
                      </div>
                    </div>
                  </div>
                </section>
              )}
              {!drafted && !statement && form && doc.status !== 'rejected' && (
                <section className="ci-form-panel space-y-3">
                  <div className="ci-form-panel-title"><span>The draft</span>
                    <Button size="sm" variant="ghost" onClick={() => autofill()} disabled={!doc.extracted}>Autofill (Ctrl+F)</Button></div>
                  <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="What it is">
                    {KINDS.map(k => (
                      <button key={k.key} type="button" role="radio" aria-checked={form.kind === k.key} title={k.hint}
                        onClick={() => setForm(formFrom(fields, { kind: k.key, parties, today }))}
                        className={`rounded-full px-3 py-1.5 text-xs font-semibold ${form.kind === k.key ? 'bg-[#0A84FF] text-white' : 'bg-[#1D1D1F]/[0.05] text-[#6E6E73] hover:text-[#1D1D1F]'}`}>{k.label}</button>
                    ))}
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label={form.kind === 'receipt' ? 'Customer' : 'Supplier'} hint={form.party_how === 'gstin' ? 'found by the GSTIN read' : form.party_how === 'name' ? 'found by the name read' : 'not found: pick the party (Alt+C makes one)'}>
                      <LedgerPicker bookId={book.id} ledgers={ledgers.ledgers ? partyLedgers : null} value={form.party_ledger_id} onChange={v => set('party_ledger_id', v)}
                        canCreate={can('ledger')} onCreated={() => ledgers.reload()} />
                    </Field>
                    <div ref={dateRef}><Field label="Entry date (F9)">
                      <Input type="date" value={form.date ?? ''} onChange={e => set('date', e.target.value)} />
                    </Field></div>
                    {form.kind === 'receipt' ? (
                      <>
                        <div ref={ledgerBox}><Field label="Into (bank or cash) — F8">
                          <LedgerPicker bookId={book.id} ledgers={ledgers.ledgers ? bankLedgers : null} value={form.bank_ledger_id} onChange={v => set('bank_ledger_id', v)} />
                        </Field></div>
                        <Field label="Amount"><Input inputMode="decimal" value={form.amount_text} onChange={e => set('amount_text', e.target.value)} className="text-right tabular-nums" /></Field>
                        <Field label="Against invoice no." hint="its bill is settled when it is open; else the money stays on account">
                          <Input value={form.bill_no} onChange={e => set('bill_no', e.target.value)} />
                        </Field>
                      </>
                    ) : (
                      <>
                        <Field label="Supplier's invoice no."><Input value={form.bill_no} onChange={e => set('bill_no', e.target.value)} /></Field>
                        <Field label="Invoice date"><Input type="date" value={form.bill_date ?? ''} onChange={e => set('bill_date', e.target.value)} /></Field>
                        <div ref={ledgerBox} className="sm:col-span-2"><Field label="Booked to (F8)" hint={form.kind === 'expense' ? 'the expense ledger' : 'the purchases ledger'}>
                          <LedgerPicker bookId={book.id} ledgers={ledgers.ledgers ? itemLedgers : null} value={form.ledger_id} onChange={v => set('ledger_id', v)}
                            canCreate={can('ledger')} onCreated={() => ledgers.reload()} />
                        </Field></div>
                        <Field label="Taxable value"><Input inputMode="decimal" value={form.taxable_text} onChange={e => set('taxable_text', e.target.value)} className="text-right tabular-nums" /></Field>
                        <Field label="HSN / SAC"><Input value={form.hsn_sac} onChange={e => set('hsn_sac', e.target.value)} /></Field>
                        <Field label="GST rate %"><Input inputMode="decimal" value={form.gst_rate_text} onChange={e => set('gst_rate_text', e.target.value)} className="text-right" /></Field>
                        <Field label="Place of supply">
                          <select className={selectCls} value={form.place_of_supply ?? ''} onChange={e => set('place_of_supply', e.target.value)}>
                            <option value="">The book's state</option>
                            {Object.entries(ctx?.states ?? {}).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([code, name]) => <option key={code} value={code}>{code} {name}</option>)}
                          </select>
                        </Field>
                        <Field label="Input tax credit">
                          <select className={selectCls} value={form.itc} onChange={e => set('itc', e.target.value)}>
                            <option value="eligible">Eligible</option><option value="ineligible">Ineligible</option><option value="blocked">Blocked (s.17(5))</option>
                          </select>
                        </Field>
                        <Field label="Due date"><Input type="date" value={form.due_date ?? ''} onChange={e => set('due_date', e.target.value)} /></Field>
                        <div className="flex flex-col gap-2 sm:col-span-2">
                          <Checkbox label="The rate is confirmed (no active rule, or a rate other than the rule's)" checked={form.rate_confirmed} onChange={e => set('rate_confirmed', e.target.checked)} />
                          <Checkbox label="Reverse charge" checked={form.reverse_charge} onChange={e => set('reverse_charge', e.target.checked)} />
                          <Checkbox label="Deduct TDS" checked={form.tds_apply} onChange={e => set('tds_apply', e.target.checked)} />
                          {form.tds_apply && (
                            <select className={selectCls} value={form.tds_rule_id} onChange={e => set('tds_rule_id', e.target.value)}>
                              <option value="">The section on the supplier's ledger</option>
                              {(ctx?.rules?.tds ?? []).map(r => <option key={r.id} value={r.id}>{r.title} ({r.rule_key})</option>)}
                            </select>
                          )}
                        </div>
                      </>
                    )}
                    <Field label="Document total" hint="as read; the draft is checked against it"><Input inputMode="decimal" value={form.total_text} onChange={e => set('total_text', e.target.value)} className="text-right tabular-nums" /></Field>
                    <Field label="Narration" className="sm:col-span-2"><Textarea value={form.narration} onChange={e => set('narration', e.target.value)} /></Field>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 border-t border-[#1D1D1F]/[0.06] pt-3">
                    <Button onClick={() => save()} disabled={!mayEnter || !answer?.preview || answer.preview.problems?.length > 0}>Save draft (F10)</Button>
                    <span className="text-xs text-[#6E6E73]">{mayEnter ? 'A draft only: it posts once it is submitted from Vouchers.' : 'Making drafts needs the right to enter vouchers.'}</span>
                  </div>
                </section>
              )}
              {!drafted && !statement && form && doc.status !== 'rejected' && (
                <section className="ci-form-panel">
                  <div className="ci-form-panel-title"><span>As it will post</span>{building && <span className="text-[11px] text-[#86868B]">building…</span>}</div>
                  <PreviewPanel answer={answer} docTotal={paiseOrNull(form.total_text) ?? docTotal} busy={building} />
                </section>
              )}
              {doc.status === 'rejected' && (
                <section className="ci-form-panel text-sm">
                  <p className="font-semibold">Rejected: not to be entered.</p>
                  {doc.notes && <p className="mt-1 whitespace-pre-line text-[#6E6E73]">{doc.notes}</p>}
                  {mayEnter && <Button className="mt-3" size="sm" variant="secondary" onClick={restore}>Restore (Alt+X)</Button>}
                </section>
              )}
            </div>
          </div>
          <KeyBar bindings={keys} />
        </div>
        <ActionRail bindings={keys} title="Document" />
      </div>

      <Drawer open={bigFile} onClose={() => setBigFile(false)} title={doc.file_name} subtitle="Alt+I · Esc closes" width="xl">
        <FilePane doc={doc} url={fileUrl} failed={fileFailed} tall />
      </Drawer>
      <Drawer open={dupOpen} onClose={() => setDupOpen(false)} title="Potential duplicates" subtitle="Ctrl+S · what in the books looks like this document">
        {(answer?.duplicates ?? data.duplicates).length === 0
          ? <p className="text-sm text-[#6E6E73]">Nothing in the books has this file, this GSTIN and invoice number, or this amount, date and party.</p>
          : (
            <ul className="space-y-3">
              {(answer?.duplicates ?? data.duplicates).map((d, i) => (
                <li key={i} className="rounded-xl border border-[#1D1D1F]/[0.08] p-3 text-sm">
                  <div className="mb-1 text-[11px] font-bold uppercase tracking-wide text-amber-700">{d.kind === 'file' ? 'The same file' : d.kind === 'gstin_invoice' ? 'Same GSTIN and invoice number' : 'Same amount, date and party'}</div>
                  <p>{d.message}</p>
                  {d.voucher && <LinkText onClick={() => shell.open(`vouchers/${d.voucher.id}`)}>Open {d.voucher.number || 'the entry'}</LinkText>}
                  {d.document && <LinkText onClick={() => { setDupOpen(false); onOpen(d.document.id); }}>Open {d.document.file_name}</LinkText>}
                </li>
              ))}
            </ul>
          )}
      </Drawer>
      <RelatedDrawer open={related.open} onClose={related.hide} title={`Related to ${doc.file_name}`} groups={relatedGroups} />
      <ConfirmDialog open={Boolean(confirm)} onClose={() => setConfirm(null)} title="Possibly in the books already"
        message={confirm ? `${confirm.map(d => d.message).join(' ')} Make the draft anyway only if this is a different bill.` : ''}
        confirmLabel="Make the draft anyway" onConfirm={() => { setConfirm(null); save({ anyway: true }); }} />
      <Modal open={rejecting} onClose={() => setRejecting(false)} title="Reject this document" footer={(
        <div className="flex justify-end gap-2"><Button variant="secondary" onClick={() => setRejecting(false)}>Cancel</Button>
          <Button variant="danger" onClick={reject} disabled={!reason.trim()}>Reject</Button></div>
      )}>
        <Field label="Why is it not to be entered?" hint="a quotation, a copy, sent by mistake… The reason stays with it.">
          <Textarea value={reason} onChange={e => setReason(e.target.value)} autoFocus />
        </Field>
      </Modal>
      <ConfirmDialog open={leaving} onClose={() => setLeaving(false)} title="Leave without saving?" message="The changes to this draft are not saved."
        confirmLabel="Leave" danger onConfirm={() => { setLeaving(false); onBack(); }} />
    </div>
  );
}
