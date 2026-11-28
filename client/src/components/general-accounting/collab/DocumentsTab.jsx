// The Documents tab of a record's drawer (RecordDrawer.jsx): the files attached to the record — a bill's scan, a contract, a filing
// acknowledgement — each looked at in the drawer (PDFs and pictures), downloaded, or taken off with a reason; a new file uploaded and
// attached (at most 15 MB; the same file already in the books is attached, not kept twice), or one already in the books attached.
// The outside reviewers look and download, and attach nothing. A document attached to a posted voucher stays with it.
//
// Files travel with the login's token (useRecordPanel.js gaDocumentBlob), and a look is drawn from a blob: URL that is let go when the
// look closes. Nothing here is a dialog of its own: a look and a "take it off?" open in the tab, so Esc closes the drawer and nothing
// under it. Ctrl+A attaches the chosen file.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, Eye, FileImage, FileSpreadsheet, FileText, Paperclip, Upload, X } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, Field, Input, useToast } from '../../ui.jsx';
import { Kbd } from '../shell/GaMenu.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { gaDocumentBlob, gaFileBase64, gaSaveBlob } from './useRecordPanel.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaKeyLabel } from '../../../lib/general-accounting/keymatch.js';
import {
  GA_DOC_ACCEPT, GA_DOC_KINDS, gaAgoText, gaDocKindLabel, gaDocPreview, gaDocProblem, gaRecordNoun, gaSizeText,
} from '../../../lib/general-accounting/collab.js';

const selectCls = 'h-10 w-full rounded-xl border border-[#1D1D1F]/[0.10] bg-white/75 px-3 text-sm font-medium text-[#1D1D1F] outline-none focus:border-[#0A84FF] focus:ring-[3px] focus:ring-[#0A84FF]/25';
const iconOf = mime => (gaDocPreview(mime) === 'image' ? FileImage : /sheet|excel|csv/.test(String(mime)) ? FileSpreadsheet : FileText);
// The kind a new file starts as: what a voucher's file usually is.
const kindFor = entity => (entity === 'voucher' || entity === 'bill' ? 'bill' : entity === 'compliance_item' ? 'filing_ack' : entity === 'bank_recon' ? 'bank_statement' : 'other');

// A file looked at in the tab (and in My work's documents): a picture, or a PDF in the browser's own viewer. The blob: URL is let go
// when the look closes.
export function Look({ doc, onClose }) {
  const [url, setUrl] = useState(null);
  const [failed, setFailed] = useState('');
  useEffect(() => {
    let live = true;
    let made = null;
    gaDocumentBlob(doc.id).then(blob => {
      made = URL.createObjectURL(blob);
      if (live) setUrl(made); else URL.revokeObjectURL(made);
    }, e => { if (live) setFailed(e.message); });
    return () => { live = false; if (made) URL.revokeObjectURL(made); };
  }, [doc.id]);
  const kind = gaDocPreview(doc.mime);
  return (
    <div className="rounded-2xl border border-[#1D1D1F]/[0.08] bg-white/80 p-2">
      <div className="mb-2 flex items-center gap-2 px-1">
        <span className="min-w-0 flex-1 truncate text-xs font-semibold text-[#1D1D1F]">{doc.file_name}</span>
        <Button size="sm" variant="ghost" onClick={onClose}><X size={13} /> Close the look</Button>
      </div>
      {failed && <p className="px-1 py-6 text-center text-sm text-red-600">{failed}</p>}
      {!failed && !url && <p className="px-1 py-6 text-center text-sm text-[#86868B]">Loading the file…</p>}
      {url && kind === 'image' && <img src={url} alt={doc.file_name} className="mx-auto max-h-[60vh] rounded-lg object-contain" />}
      {url && kind === 'pdf' && <iframe title={doc.file_name} src={url} className="h-[60vh] w-full rounded-lg border border-slate-200 bg-white" />}
    </div>
  );
}

// One attached document: what it is, who put it there, and what can be done with it.
function DocRow({ doc, onLook, onChanged, locked }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const [taking, setTaking] = useState(false);
  const [reason, setReason] = useState('');
  const Icon = iconOf(doc.mime);
  const save = async () => {
    try { gaSaveBlob(await gaDocumentBlob(doc.id, { download: true }), doc.file_name); } catch (e) { toast.error(e.message); }
  };
  const takeOff = async () => {
    try {
      await api.del(`/general-accounting/documents/${doc.id}/links/${doc.link_id}`, { reason });
      toast.success('Document taken off this record');
      setTaking(false);
      await onChanged();
    } catch (e) { noAnswer(e); await onChanged(); }
  };
  return (
    <li className="rounded-2xl border border-[#1D1D1F]/[0.06] bg-white/70 px-3 py-2.5">
      <div className="flex items-start gap-2.5">
        <Icon size={18} className="mt-0.5 shrink-0 text-[#6E6E73]" aria-hidden />
        <div className="min-w-0 flex-1">
          {gaDocPreview(doc.mime)
            ? <button type="button" onClick={() => onLook(doc)} className="break-all text-left text-sm font-semibold text-[#0064D2] hover:underline">{doc.file_name}</button>
            : <span className="break-all text-sm font-semibold text-[#1D1D1F]">{doc.file_name}</span>}
          <p className="mt-0.5 text-xs text-[#6E6E73]">
            {gaDocKindLabel(doc.kind)} · {gaSizeText(doc.size_bytes)} · {doc.linked_by ? `attached by ${doc.linked_by}` : `uploaded by ${doc.uploaded_by ?? 'someone'}`}
            {' '}{gaAgoText(doc.linked_at ?? doc.uploaded_at)}
          </p>
          {doc.notes && <p className="mt-0.5 text-xs text-[#6E6E73]">{doc.notes}</p>}
        </div>
        <div className="flex shrink-0 flex-wrap justify-end gap-1">
          {gaDocPreview(doc.mime) && <Button size="sm" variant="ghost" onClick={() => onLook(doc)} aria-label={`Look at ${doc.file_name}`}><Eye size={13} /></Button>}
          <Button size="sm" variant="secondary" onClick={save} aria-label={`Download ${doc.file_name}`}><Download size={13} /> Download</Button>
          {doc.can_unlink && !taking && <Button size="sm" variant="ghost" onClick={() => setTaking(true)}>Take off</Button>}
        </div>
      </div>
      {locked && doc.link_id != null && !doc.can_unlink && (
        <p className="mt-1 text-[11px] text-[#86868B]">Attached to a posted voucher: it stays with it.</p>
      )}
      {taking && (
        <div className="mt-2 flex flex-wrap items-end gap-2 rounded-xl bg-[#1D1D1F]/[0.03] p-2">
          <div className="min-w-[12rem] flex-1">
            <Input autoFocus value={reason} maxLength={500} onChange={e => setReason(e.target.value)} placeholder="Why is it taken off? (required)" aria-label="Reason" />
          </div>
          <Button size="sm" variant="danger" onClick={takeOff} disabled={!reason.trim()}>Take it off</Button>
          <Button size="sm" variant="ghost" onClick={() => { setTaking(false); setReason(''); }}>Keep it</Button>
        </div>
      )}
    </li>
  );
}

// Attach a document that is already in the books (the inbox's, another record's): the book's list, narrowed as one types.
function AttachExisting({ book, record, attached, onDone }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const [list, setList] = useState(null);
  const [failed, setFailed] = useState(false);
  const [filter, setFilter] = useState('');
  useEffect(() => {
    let live = true;
    api.get(`/general-accounting/documents?book=${book.id}`)
      .then(out => { if (live) setList(out.documents); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [book.id]);
  const words = filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = (list ?? []).filter(d => !attached.has(d.id) && words.every(w => `${d.file_name} ${gaDocKindLabel(d.kind)}`.toLowerCase().includes(w))).slice(0, 30);
  const attach = async doc => {
    try {
      const out = await api.post(`/general-accounting/documents/${doc.id}/links`, { entity: record.entity, entity_id: record.id });
      toast.success(out.link?.already ? 'It was attached already' : 'Document attached');
      await onDone();
    } catch (e) { noAnswer(e); }
  };
  return (
    <div className="rounded-2xl border border-[#1D1D1F]/[0.08] bg-white/60 p-3">
      <Input autoFocus value={filter} onChange={e => setFilter(e.target.value)} placeholder="Narrow by file name…" aria-label="Narrow the documents" />
      {failed && <p className="mt-2 text-sm text-red-600">Couldn't load the book's documents.</p>}
      {!failed && !list && <p className="mt-2 text-sm text-[#86868B]">Loading…</p>}
      {list && (
        <ul className="mt-2 max-h-60 space-y-1 overflow-y-auto">
          {shown.map(d => (
            <li key={d.id} className="flex items-center gap-2 rounded-xl px-2 py-1.5 hover:bg-[#1D1D1F]/[0.04]">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-[#1D1D1F]">{d.file_name}</span>
                <span className="block truncate text-[11px] text-[#86868B]">{gaDocKindLabel(d.kind)} · {gaSizeText(d.size_bytes)} · {d.records.length ? d.records.map(r => r.label).join(', ') : 'on no record yet'}</span>
              </span>
              <Button size="sm" variant="secondary" onClick={() => attach(d)}>Attach</Button>
            </li>
          ))}
          {shown.length === 0 && <li className="px-2 py-3 text-sm text-[#86868B]">{words.length ? 'No document matches.' : 'No other document in the books.'}</li>}
        </ul>
      )}
    </div>
  );
}

export default function DocumentsTab({ book, record, can, documents, onChanged, active }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const picker = useRef(null);
  const [file, setFile] = useState(null);
  const [kind, setKind] = useState(() => kindFor(record.entity));
  const [notes, setNotes] = useState('');
  const [sending, setSending] = useState(false);
  const [look, setLook] = useState(null);
  const [existing, setExisting] = useState(false);
  const problem = file ? gaDocProblem({ name: file.name, size: file.size }) : '';
  const ready = can.upload && file != null && problem === '' && !sending;
  const attached = useMemo(() => new Set(documents.map(d => d.id)), [documents]);

  const upload = async () => {
    if (!ready) return;
    setSending(true);
    try {
      const content = await gaFileBase64(file);
      const out = await api.post('/general-accounting/documents', {
        entity: record.entity, entity_id: record.id, file_name: file.name, kind, notes: notes.trim() || null, content_base64: content,
      });
      toast.success(out.link?.already ? 'That file was attached here already' : 'File attached');
      for (const w of out.warnings ?? []) toast.info(w);
      setFile(null);
      setNotes('');
      if (picker.current) picker.current.value = '';
      await onChanged();
    } catch (e) { noAnswer(e); } finally { setSending(false); }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Attach the file', run: upload, inInputs: true, when: () => ready }], { scope: 'Record documents', enabled: active });

  return (
    <div className="flex flex-col gap-3">
      {look && <Look doc={look} onClose={() => setLook(null)} />}
      {documents.length === 0 ? (
        <p className="rounded-xl bg-[#1D1D1F]/[0.03] px-3 py-3 text-sm text-[#6E6E73]">No documents on this {gaRecordNoun(record.entity)} yet.</p>
      ) : (
        <ul className="space-y-2">
          {documents.map(d => <DocRow key={`${d.id}:${d.link_id ?? 'made'}`} doc={d} onLook={setLook} onChanged={onChanged} locked={record.locked} />)}
        </ul>
      )}
      {can.upload && (
        <div className="rounded-2xl border border-[#1D1D1F]/[0.08] bg-white/60 p-3">
          <div className="mb-2 text-[10px] font-bold uppercase tracking-wide text-[#86868B]">Attach a file</div>
          <input ref={picker} type="file" accept={GA_DOC_ACCEPT} className="hidden" onChange={e => setFile(e.target.files?.[0] ?? null)} />
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="secondary" onClick={() => picker.current?.click()}><Paperclip size={13} /> Choose a file</Button>
            <span className="min-w-0 flex-1 truncate text-sm text-[#1D1D1F]">{file ? `${file.name} · ${gaSizeText(file.size)}` : <span className="text-[#86868B]">PDF, pictures, spreadsheets, Word, CSV — up to 15 MB</span>}</span>
          </div>
          {problem && <p className="mt-1 text-[11px] text-red-600">{problem}</p>}
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            <Field label="Kind">
              <select className={selectCls} value={kind} onChange={e => setKind(e.target.value)}>
                {GA_DOC_KINDS.map(k => <option key={k.key} value={k.key}>{k.label}</option>)}
              </select>
            </Field>
            <Field label="Note" hint="Optional">
              <Input value={notes} maxLength={2000} onChange={e => setNotes(e.target.value)} placeholder="Vendor's invoice, page 1 of 2" />
            </Field>
          </div>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <Button size="sm" variant="ghost" onClick={() => setExisting(v => !v)}>{existing ? 'Close the list' : 'Attach one already in the books'}</Button>
            <Button size="sm" onClick={upload} disabled={!ready}><Upload size={13} /> {sending ? 'Attaching…' : 'Attach'} <Kbd>{gaKeyLabel('Ctrl+A')}</Kbd></Button>
          </div>
          {existing && <div className="mt-2"><AttachExisting book={book} record={record} attached={attached} onDone={async () => { setExisting(false); await onChanged(); }} /></div>}
        </div>
      )}
    </div>
  );
}
