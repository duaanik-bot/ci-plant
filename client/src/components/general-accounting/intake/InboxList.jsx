// The inbox's list (design 2026-11-20 §8.8; master design §8: one job per screen): the documents uploaded for entry, newest first —
// what each is, who sent it, what was read from it (party, invoice number, total, how sure), and the draft made from it. A row opens the
// document's review (Inbox?document=<id>). Upload (Alt+N) takes several files at once, or files dropped on the page; each is kept, then
// read on this computer at once (pdf.js / Tesseract), its suggestions saved. F7 reads the ones still unread.
//
// GET /general-accounting/intake/documents?book&view&q (useReport: refreshed when another login changes a General Accounting table).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileText, Inbox as InboxIcon, Upload } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, DataTable, Field, KpiCard, KpiRow, PageHeader, SubTabs, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import useReport from '../useReport.js';
import ActionRail from '../shell/ActionRail.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import { useGaShell } from '../shell/context.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaDocKindLabel } from '../../../lib/general-accounting/collab.js';
import { gaFileForUpload, gaReadInBrowser } from './extract.js';
import { Confidence, DocStatus, LinkText, Money, NotConnected, dayText, gaIntakeBlob, gaScreenKeys, selectCls, sizeText } from './parts.jsx';

const VIEWS = Object.freeze([
  { key: 'review', label: 'To review' }, { key: 'drafted', label: 'Drafted' }, { key: 'rejected', label: 'Rejected' }, { key: 'all', label: 'All' },
]);
const KINDS = Object.freeze([
  { key: 'invoice', label: 'Supplier invoice' }, { key: 'bill', label: 'Expense bill' }, { key: 'receipt', label: 'Receipt / payment advice' },
  { key: 'bank_statement', label: 'Bank statement' }, { key: 'other', label: 'Other' },
]);
const READABLE = /^(application\/pdf|image\/(png|jpeg|webp|gif))$/;
const kindOfFile = file => (/\.(csv|xlsx|xls)$/i.test(file.name) ? 'bank_statement' : 'invoice');

// Upload, then read each file at once: { file, state: 'waiting' | 'sending' | 'reading' | 'done' | 'kept' | 'failed', note }.
export function UploadDialog({ book, open, onClose, onDone, files: given = [] }) {
  const toast = useToast();
  const [files, setFiles] = useState([]);
  const [kind, setKind] = useState('invoice');
  const [rows, setRows] = useState([]);
  const [busy, setBusy] = useState(false);
  const input = useRef(null);
  useEffect(() => {
    if (!open) return;
    setFiles(given);
    setRows([]);
    setKind(given.length && given.every(f => kindOfFile(f) === 'bank_statement') ? 'bank_statement' : 'invoice');
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const note = (i, state, text = '') => setRows(r => r.map((x, j) => (j === i ? { ...x, state, note: text } : x)));
  const send = async () => {
    if (!files.length) return;
    setBusy(true);
    setRows(files.map(f => ({ name: f.name, state: 'waiting', note: '' })));
    let own = { gstins: [], names: [book.name] };
    let states = null;
    try {
      const ctx = await api.get(`/general-accounting/arap/context?book=${book.id}`);
      own = { gstins: ctx.book?.gstin ? [ctx.book.gstin] : [], names: [book.name, ctx.book?.name].filter(Boolean) };
      states = ctx.states ?? null;
    } catch { /* read without the book's own identity: the reviewer sees what was read */ }
    const made = [];
    const already = [];                         // the server's word for each file it had kept before
    for (let i = 0; i < files.length; i += 1) {
      const f = files[i];
      try {
        note(i, 'sending');
        const body = { book_id: book.id, kind, file_name: f.name, ...(await gaFileForUpload(f)) };
        const answer = await api.post('/general-accounting/intake/documents', body);
        made.push(answer.document.id);
        if (answer.existing) {
          already.push(answer.warnings?.[0] ?? 'This file is already in the books. Nothing new was kept.');
          note(i, 'kept', already[already.length - 1]);
          continue;
        }
        if (kind === 'bank_statement' || !READABLE.test(answer.document.mime)) { note(i, 'done', 'Kept: open it to go on.'); continue; }
        note(i, 'reading', 'Reading on this computer…');
        const read = await gaReadInBrowser(f, {
          mime: answer.document.mime, ownGstins: own.gstins, ownNames: own.names, states,
          onProgress: p => note(i, 'reading', p.phase === 'reading' && p.pages ? `Reading page ${p.page} of ${p.pages} (OCR)…` : 'Reading…'),
        });
        await api.put(`/general-accounting/intake/documents/${answer.document.id}/extraction`, {
          engine: read.engine, pages: read.pages, text_chars: read.text_chars, fields: read.fields, warnings: read.warnings,
        });
        const found = Object.values(read.fields).filter(Boolean).length;
        note(i, 'done', `Read: ${found} of ${Object.keys(read.fields).length} fields${read.engine === 'ocr' ? ' (OCR)' : ''}.`);
      } catch (e) {
        note(i, 'failed', e.message);
      }
    }
    setBusy(false);
    // A file kept before is opened, not kept again: say so, rather than "kept".
    const fresh = made.length - already.length;
    if (fresh && !already.length) toast.success(fresh === 1 ? 'Document kept' : `${fresh} documents kept`);
    else if (fresh) toast.success(`${fresh} kept; ${already.length} already in the books`);
    else if (already.length) toast.info(already.length === 1 ? already[0] : `All ${already.length} files are already in the books. Nothing new was kept.`);
    onDone?.(made);
  };
  const tone = { waiting: 'text-[#86868B]', sending: 'text-[#0064D2]', reading: 'text-[#0064D2]', done: 'text-[#19813A]', kept: 'text-amber-700', failed: 'text-red-600' };
  return (
    <Modal open={open} onClose={busy ? () => {} : onClose} title="Upload documents" footer={(
      <div className="flex w-full items-center justify-between gap-2">
        <NotConnected />
        <div className="flex gap-2">
          <Button variant="secondary" onClick={onClose} disabled={busy}>{rows.length ? 'Close' : 'Cancel'}</Button>
          <Button onClick={send} disabled={busy || !files.length}>Upload and read</Button>
        </div>
      </div>
    )}>
      <div className="space-y-4">
        <Field label="What they are">
          <select className={selectCls} value={kind} onChange={e => setKind(e.target.value)} disabled={busy}>
            {KINDS.map(k => <option key={k.key} value={k.key}>{k.label}</option>)}
          </select>
        </Field>
        <div className="rounded-2xl border border-dashed border-[#0A84FF]/30 bg-[#0A84FF]/[0.03] p-4 text-center">
          <input ref={input} type="file" multiple className="hidden" accept=".pdf,.png,.jpg,.jpeg,.webp,.gif,.csv,.xlsx"
            onChange={e => setFiles([...e.target.files])} />
          <Button variant="secondary" onClick={() => input.current?.click()} disabled={busy}><Upload size={14} /> Choose files</Button>
          <p className="mt-2 text-xs text-[#6E6E73]">PDFs and pictures of bills, invoices and receipts (15 MB each); a bank statement as PDF, CSV or Excel.</p>
        </div>
        {(rows.length ? rows : files.map(f => ({ name: f.name, state: 'waiting', note: sizeText(f.size) }))).map((r, i) => (
          <div key={`${r.name}-${i}`} className="flex items-start gap-2 text-sm">
            <FileText size={15} className="mt-0.5 shrink-0 text-[#86868B]" />
            <span className="min-w-0 flex-1 truncate font-medium">{r.name}</span>
            <span className={`shrink-0 text-xs ${tone[r.state]}`}>{r.note || r.state}</span>
          </div>
        ))}
        <p className="text-xs text-[#86868B]">Reading happens in this browser: nothing is sent anywhere but these books. Every field read is a suggestion you check before a draft is made; the inbox never posts.</p>
      </div>
    </Modal>
  );
}

export default function InboxList({ book, can, onOpen }) {
  const toast = useToast();
  const shell = useGaShell();
  const [view, setView] = useState('review');
  const [search, setSearch] = useState('');
  const [dropped, setDropped] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [reading, setReading] = useState(false);
  const url = `/general-accounting/intake/documents?${new URLSearchParams({ book: String(book.id), view, ...(search.trim() ? { q: search.trim() } : {}) })}`;
  const list = useReport(url);
  const docs = list.data?.documents ?? null;
  const counts = list.data?.counts ?? {};
  const mayUpload = can('collaborate');
  const mayEnter = can('enter');

  // F7: read the documents still unread (each fetched and read here, its suggestions saved).
  const readUnread = useCallback(async () => {
    const unread = (docs ?? []).filter(d => d.status === 'new' && /^(application\/pdf|image\/)/.test(d.mime) && d.kind !== 'bank_statement');
    if (!unread.length) { toast.info('Nothing is waiting to be read.'); return; }
    setReading(true);
    let ok = 0;
    for (const d of unread) {
      try {
        const read = await gaReadInBrowser(await gaIntakeBlob(d.id), { mime: d.mime, ownNames: [book.name] });
        await api.put(`/general-accounting/intake/documents/${d.id}/extraction`, { engine: read.engine, pages: read.pages, text_chars: read.text_chars, fields: read.fields, warnings: read.warnings });
        ok += 1;
      } catch { /* api.js said why */ }
    }
    setReading(false);
    toast.success(`${ok} of ${unread.length} read`);
    list.reload();
  }, [docs, book.name, toast, list]);

  const keys = [
    { key: 'Alt+N', label: 'Upload', run: () => setUploading(true), when: () => mayUpload, bar: true, rail: true, hint: 'PDFs and pictures, several at once' },
    { key: 'F7', label: 'Read the unread', run: readUnread, when: () => mayEnter && (counts.unread ?? 0) > 0 && !reading, rail: true },
  ];
  useGaHotkeys(gaScreenKeys(keys), { scope: 'Inbox' });

  const columns = useMemo(() => [
    { key: 'file_name', label: 'Document', card: 'title', render: d => (
      <div className="min-w-0">
        <LinkText onClick={() => onOpen(d.id)}>{d.file_name}</LinkText>
        <div className="text-[11px] text-[#86868B]">{gaDocKindLabel(d.kind)} · {sizeText(d.size_bytes)}{d.same_file ? ' · same file kept before' : ''}</div>
      </div>
    ) },
    { key: 'uploaded_at', label: 'Uploaded', card: 'metric', sortValue: d => d.uploaded_at, render: d => (
      <div className="whitespace-nowrap text-xs"><div>{dayText(d.uploaded_at)}</div><div className="text-[#86868B]">{d.uploaded_by}</div></div>
    ) },
    { key: 'party_name', label: 'Party', card: 'subtitle', render: d => d.party_name || <span className="text-[#86868B]">—</span> },
    { key: 'invoice_no', label: 'Invoice no.', render: d => <span className="whitespace-nowrap">{d.invoice_no || '—'}</span> },
    { key: 'invoice_date', label: 'Date', render: d => <span className="whitespace-nowrap">{d.invoice_date || '—'}</span> },
    { key: 'total_paise', label: 'Total', align: 'right', render: d => <Money paise={d.total_paise} className="font-semibold" /> },
    { key: 'confidence', label: 'Reading', card: 'metric', render: d => (d.read ? <Confidence value={d.confidence} /> : <span className="text-xs text-[#86868B]">not read</span>) },
    { key: 'status', label: 'Status', card: 'status', render: d => <DocStatus status={d.status} /> },
    { key: 'voucher', label: 'Entry', sortable: false, render: d => (d.voucher
      ? <LinkText onClick={() => shell.open(`vouchers/${d.voucher.id}`)}>{d.voucher.number || `Draft #${d.voucher.id}`}</LinkText>
      : <span className="text-[#86868B]">—</span>) },
  ], [onOpen, shell]);

  const onDrop = e => {
    e.preventDefault();
    if (!mayUpload) return;
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length) { setDropped(files); setUploading(true); }
  };

  return (
    <div onDragOver={e => { if (mayUpload) e.preventDefault(); }} onDrop={onDrop}>
      <PageHeader title="Inbox" subtitle={`${book.name} · bills, invoices and receipts to enter — read on this computer, checked by you, saved as drafts`}
        actions={<div className="flex items-center gap-2"><NotConnected />{mayUpload && <Button onClick={() => setUploading(true)}><Upload size={14} /> Upload</Button>}</div>} />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_13rem]">
        <div className="min-w-0 space-y-4">
          <KpiRow cols={4}>
            <KpiCard compact label="To review" value={counts.review ?? '—'} sub={counts.unread ? `${counts.unread} not read yet` : 'all read'} icon={InboxIcon}
              onClick={() => setView('review')} active={view === 'review'} />
            <KpiCard compact label="Drafted" value={counts.drafted ?? '—'} sub="made into draft entries" onClick={() => setView('drafted')} active={view === 'drafted'} />
            <KpiCard compact label="Rejected" value={counts.rejected ?? '—'} sub="not to be entered" onClick={() => setView('rejected')} active={view === 'rejected'} />
            <KpiCard compact label="All documents" value={counts.all ?? '—'} sub="kept for entry" onClick={() => setView('all')} active={view === 'all'} />
          </KpiRow>
          <SubTabs views={VIEWS.map(v => ({ ...v, count: counts[v.key] }))} active={view} onChange={setView} />
          <LoadNotice failed={list.failed} shown={Boolean(docs)} what="the inbox" onRetry={list.reload} />
          {docs && (
            <DataTable rows={docs} columns={columns} getRowId={d => d.id} onRowClick={d => onOpen(d.id)} keyboardSelect
              searchValue={search} onSearchChange={setSearch} searchPlaceholder="Find a file, party or invoice number…"
              empty={view === 'review' ? 'Nothing waiting. Upload bills and invoices (Alt+N), or drop them on this page.' : 'Nothing here.'}
              exportName="Inbox" exportSubtitle={`${book.name} · ${VIEWS.find(v => v.key === view)?.label}`} defaultSort={{ key: 'uploaded_at', dir: 'desc' }} />
          )}
          {!docs && !list.failed && <p className="py-12 text-center text-sm text-gray-400">Loading…</p>}
          <KeyBar bindings={keys} extra={reading ? 'Reading…' : null} />
        </div>
        <ActionRail bindings={keys} title="Inbox" />
      </div>
      <UploadDialog book={book} open={uploading} files={dropped ?? []}
        onClose={() => { setUploading(false); setDropped(null); }}
        onDone={ids => { list.reload(); if (ids.length === 1) { setUploading(false); setDropped(null); onOpen(ids[0]); } }} />
    </div>
  );
}
