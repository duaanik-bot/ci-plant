// My work: what is waiting for this login, across every book it holds (design 2026-11-20 §8.7; master design §6, route
// /general-accounting/my-work). Props: { me, book, can, setBook, reloadMe }, as every page of the shell is given.
//
//   ?tab=waiting       Waiting for me: the tasks given to me, the entries waiting for my approval, my drafts sent back, the compliance
//                      items I own, and the newest comments by others on the records I made or commented on (the default)
//   ?tab=threads       the comment threads of the book on screen (the outside CA's view of the conversation)
//   ?tab=documents     the documents of the book on screen, each with the records it is attached to
//   ?tab=gave          the tasks I gave others, still open
//   ?record=<entity>:<id>   that record's drawer, open over the page (comments, tasks, documents, history): a shared link lands here
//   ?task=<id>         a task's bell: its record's drawer opens on its tasks, or the task is lit in the list
//
// One focused job (master design §8.1): what needs me. Everything on it is a link: a voucher opens in the Day Book (its own book,
// R47), any other record opens its drawer here, a document is looked at or downloaded. The figures are the server's (GET
// /general-accounting/my-work, one request, asked again when a General Accounting table changes); the threads and the documents are asked
// only while their view is on show (ruling R72). Keys, shown in the rail and the bar: Alt+W, Alt+T, Alt+D and Alt+I move between the
// views, Alt+N gives a new task (a short form in a modal). The outside reviewers (an auditor, the external CA) are told in one line what
// they may do here: read, comment, download.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { CheckCircle2, ClipboardList, Download, FileText, Hourglass, ListChecks, MessageSquare, Plus, Undo2 } from 'lucide-react';
import { api } from '../../api.js';
import { Button, DataTable, Field, Input, KpiCard, KpiRow, PageHeader, SubTabs, Textarea, useToast } from '../../components/ui.jsx';
import Modal from '../../components/general-accounting/shell/GaDialog.jsx';
import RecordDrawer from '../../components/general-accounting/collab/RecordDrawer.jsx';
import { Look } from '../../components/general-accounting/collab/DocumentsTab.jsx';
import { gaDocumentBlob, gaSaveBlob } from '../../components/general-accounting/collab/useRecordPanel.js';
import ActionRail from '../../components/general-accounting/shell/ActionRail.jsx';
import KeyBar from '../../components/general-accounting/shell/KeyBar.jsx';
import { useGaShell } from '../../components/general-accounting/shell/context.js';
import useNoAnswer from '../../components/general-accounting/useNoAnswer.js';
import useRealtimeRefresh from '../../lib/useRealtimeRefresh.js';
import { newestAnswerGate } from '../../lib/newestAnswer.js';
import { useGaHotkeys } from '../../lib/general-accounting/hotkeys.js';
import { GA_EXT_TABLES, GA_TABLES } from '../../lib/general-accounting/tables.js';
import { gaBookOf } from '../../lib/general-accounting/book.js';
import { gaFormatINR } from '../../lib/general-accounting/money.js';
import { gaTypeLabel } from '../../lib/general-accounting/voucher.js';
import { gaQueryWith } from '../../lib/general-accounting/page.js';
import {
  GA_TASK_TITLE_MAX, gaAgoText, gaDayText, gaDocKindLabel, gaDocPreview, gaMyWorkCounts, gaRecordFromQuery, gaRecordLabel, gaSizeText, gaTaskDue,
} from '../../lib/general-accounting/collab.js';

const VIEWS = Object.freeze(['waiting', 'threads', 'documents', 'gave']);
const TABLES = Object.freeze([...GA_TABLES, ...GA_EXT_TABLES]);
const selectCls = 'h-10 w-full rounded-xl border border-[#1D1D1F]/[0.10] bg-white/75 px-3 text-sm font-medium text-[#1D1D1F] outline-none focus:border-[#0A84FF] focus:ring-[3px] focus:ring-[#0A84FF]/25';

// One read: the newest answer for `url`, asked again when one of `tables` changes; `failed` when the newest request failed.
function useRead(url, tables) {
  const [answer, setAnswer] = useState({ url: null, data: null });
  const [failed, setFailed] = useState(false);
  const gate = useRef(null);
  if (!gate.current) gate.current = newestAnswerGate();
  const load = useCallback(async () => {
    if (!url) return;
    const seq = gate.current.begin();
    try {
      const data = await api.get(url);
      if (gate.current.accept(seq)) { setAnswer({ url, data }); setFailed(false); }
    } catch { setFailed(true); }
  }, [url]);
  useEffect(() => { load(); }, [load]);
  useRealtimeRefresh(load, tables, { enabled: Boolean(url) });
  return { data: answer.url === url ? answer.data : null, failed, reload: load };
}

// A section of the Waiting view: drawn only when it has something in it.
function Section({ title, icon: Icon, count, children }) {
  return (
    <section className="ci-form-panel">
      <div className="ci-form-panel-title"><span className="flex items-center gap-2"><Icon size={14} aria-hidden /> {title}</span>
        <span className="rounded-full bg-[#1D1D1F]/[0.06] px-2 text-[11px] tabular-nums text-[#6E6E73]">{count}</span></div>
      {children}
    </section>
  );
}

const LinkText = ({ onClick, children }) => (
  <button type="button" onClick={e => { e.stopPropagation(); onClick(); }} className="text-left font-semibold text-[#0064D2] hover:underline">{children}</button>
);

// Give a task on the book, or cancel one with its reason: two short forms, in the shared Modal.
function GiveTask({ book, people, onClose, onDone }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const [form, setForm] = useState({ title: '', assignee: '', due: '', details: '' });
  const [problem, setProblem] = useState('');
  const set = (key, value) => setForm(f => ({ ...f, [key]: value }));
  const ready = form.title.trim() !== '' && form.assignee !== '';
  const give = async () => {
    if (!ready) return;
    try {
      const out = await api.post('/general-accounting/tasks', {
        book_id: book.id, title: form.title, details: form.details || null, assignee_id: Number(form.assignee), due_on: form.due || null,
      });
      toast.success(`Task given to ${out.task.assignee}`);
      for (const w of out.warnings ?? []) toast.info(w);
      await onDone();
    } catch (e) { noAnswer(e); if (Number.isInteger(e?.status)) setProblem(e.message); }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Give the task', run: give, inInputs: true, when: () => ready }], { scope: 'New task' });
  return (
    <Modal open onClose={onClose} title={`New task · ${book.name}`}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={give} disabled={!ready}>Give task</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="What is to be done" required className="sm:col-span-2">
          <Input autoFocus value={form.title} maxLength={GA_TASK_TITLE_MAX} onChange={e => set('title', e.target.value)} placeholder="Count the petty cash" />
        </Field>
        <Field label="For" required>
          <select className={selectCls} value={form.assignee} onChange={e => set('assignee', e.target.value)}>
            <option value="">Choose someone…</option>
            {people.map(p => <option key={p.id} value={p.id}>{p.name}{p.title ? ` — ${p.title}` : ''}{p.limited ? ' (some departments)' : ''}</option>)}
          </select>
        </Field>
        <Field label="Due" hint="Optional"><Input type="date" value={form.due} onChange={e => set('due', e.target.value)} /></Field>
        <Field label="Details" hint="Optional" className="sm:col-span-2"><Textarea value={form.details} maxLength={2000} onChange={e => set('details', e.target.value)} /></Field>
      </div>
      {problem && <p className="mt-2 text-[11px] text-red-600">{problem}</p>}
      <p className="mt-3 text-[11px] text-[#86868B]">Ctrl+A gives the task · Esc closes. The person is told in their bell.</p>
    </Modal>
  );
}

function CancelTask({ task, onClose, onDone }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const [reason, setReason] = useState('');
  const cancel = async () => {
    try {
      await api.post(`/general-accounting/tasks/${task.id}/cancel`, { reason });
      toast.success('Task cancelled');
      await onDone();
    } catch (e) { noAnswer(e); }
  };
  return (
    <Modal open onClose={onClose} title="Cancel the task"
      footer={<><Button variant="secondary" onClick={onClose}>Keep it</Button><Button variant="danger" onClick={cancel} disabled={!reason.trim()}>Cancel the task</Button></>}>
      <p className="mb-2 text-sm text-[#1D1D1F]">{task.title} · for {task.assignee}</p>
      <Field label="Why" required hint="It stays in the task's history."><Textarea autoFocus value={reason} maxLength={500} onChange={e => setReason(e.target.value)} /></Field>
    </Modal>
  );
}

export default function MyWork({ me, book }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const shell = useGaShell();
  const [query, setQuery] = useSearchParams();
  const view = VIEWS.includes(query.get('tab')) ? query.get('tab') : 'waiting';
  const rec = gaRecordFromQuery(query.get('record'));
  const [recBook, setRecBook] = useState(null);     // the book of the record opened from a row (a link names none)
  const [panelTab, setPanelTab] = useState('comments');
  const [giving, setGiving] = useState(false);
  const [cancelling, setCancelling] = useState(null);
  const [look, setLook] = useState(null);
  const [lit, setLit] = useState(null);

  const work = useRead('/general-accounting/my-work', TABLES);
  const threads = useRead(view === 'threads' ? `/general-accounting/threads?book=${book.id}` : null, TABLES);
  const docs = useRead(view === 'documents' ? `/general-accounting/documents?book=${book.id}` : null, TABLES);
  const data = work.data;
  const today = data?.today ?? null;
  const counts = gaMyWorkCounts(data, today);
  const here = data?.books?.find(b => b.id === book.id) ?? null;
  const people = data?.people?.[book.id] ?? [];
  const many = (data?.books?.length ?? 0) > 1;
  const codeOf = id => gaBookOf(me.books, id)?.code ?? '';

  const go = next => setQuery(prev => gaQueryWith(prev, { tab: next === 'waiting' ? null : next }), { replace: true });
  const openRecord = (entity, id, bookId = null, tab = 'comments') => {
    setPanelTab(tab);
    setRecBook(bookId);
    setQuery(prev => gaQueryWith(prev, { record: `${entity}:${id}` }));
  };
  const closeRecord = () => setQuery(prev => gaQueryWith(prev, { record: null }), { replace: true });
  // A voucher opens in the Day Book; one of another book switches the shell to it there (VoucherDetail, ruling R47).
  const openVoucher = (row, tab = null) => shell.open(`vouchers?voucher=${row.id}${tab ? `&tab=${tab}` : ''}`);
  const openItem = row => (row.record?.entity === 'voucher' ? openVoucher({ id: row.record.id, book_id: row.book_id })
    : openRecord(row.record.entity, row.record.id, row.book_id));

  // A task's bell (?task=<id>): its record's drawer on its tasks, or the task lit in the list.
  const asked = query.get('task');
  useEffect(() => {
    if (!asked || !data) return;
    const task = [...data.tasks, ...data.assigned].find(t => String(t.id) === asked);
    setQuery(prev => gaQueryWith(prev, { task: null }), { replace: true });
    if (!task) return;
    if (task.record?.visible) openRecord(task.record.entity, task.record.id, task.book_id, 'tasks');
    else { setLit(task.id); if (data.assigned.some(t => t.id === task.id)) go('gave'); }
  }, [asked, data]); // eslint-disable-line react-hooks/exhaustive-deps

  const done = async task => {
    try {
      await api.post(`/general-accounting/tasks/${task.id}/done`, {});
      toast.success('Task done');
      await work.reload();
    } catch (e) { noAnswer(e); await work.reload(); }
  };
  const download = async doc => {
    try { gaSaveBlob(await gaDocumentBlob(doc.id, { download: true }), doc.file_name); } catch (e) { toast.error(e.message); }
  };

  const keys = [
    { key: 'Alt+N', label: 'New task', run: () => setGiving(true), bar: true, show: people.length > 0, when: () => people.length > 0 },
    { key: 'Alt+W', label: 'Waiting for me', run: () => go('waiting'), rail: true, group: 'Show' },
    { key: 'Alt+T', label: 'Comment threads', run: () => go('threads'), rail: true, group: 'Show' },
    { key: 'Alt+D', label: 'Documents', run: () => go('documents'), rail: true, group: 'Show' },
    { key: 'Alt+I', label: 'Tasks I gave', run: () => go('gave'), rail: true, group: 'Show' },
  ];
  useGaHotkeys(keys, { scope: 'My work', enabled: !rec && !giving && !cancelling && !look });

  // ── the columns ────────────────────────────────────────────────────────────────────────────────────────────────────
  const recordCell = r => {
    if (!r.record) return <span className="text-gray-400">—</span>;
    if (!r.record.visible) return <span className="text-xs text-[#86868B]">a {gaRecordLabel(r.record.entity).toLowerCase()} outside your departments</span>;
    return <LinkText onClick={() => openItem(r)}>{r.record.label}</LinkText>;
  };
  const dueCell = t => {
    const due = gaTaskDue(t, today);
    return <span className={due.overdue ? 'font-semibold text-red-600' : due.soon ? 'font-semibold text-amber-700' : 'text-[#6E6E73]'}>{due.text}</span>;
  };
  const bookCol = many ? [{ key: 'book_id', label: 'Book', sortValue: r => codeOf(r.book_id), render: r => codeOf(r.book_id) }] : [];
  const taskCols = (mine) => [
    { key: 'title', label: 'Task', card: 'title', render: t => (
      <div className="min-w-0">
        <div className="font-semibold text-[#1D1D1F]">{t.title}</div>
        {t.details && <div className="truncate text-xs text-[#6E6E73]">{t.details}</div>}
      </div>) },
    { key: 'record', label: 'About', sortable: false, render: recordCell },
    ...bookCol,
    { key: 'due_on', label: 'Due', sortValue: t => t.due_on ?? '9999-99-99', render: dueCell },
    mine ? { key: 'created_by', label: 'From' } : { key: 'assignee', label: 'For' },
    { key: '_actions', label: '', card: 'actions', render: t => (
      <div className="flex justify-end gap-1.5">
        {t.can?.done && <Button size="sm" variant="secondary" onClick={() => done(t)}><CheckCircle2 size={13} /> Done</Button>}
        {!mine && t.can?.cancel && <Button size="sm" variant="ghost" onClick={() => setCancelling(t)}>Cancel</Button>}
      </div>) },
  ];
  const approvalCols = [
    { key: 'number', label: 'Entry', card: 'title', render: v => <LinkText onClick={() => openVoucher(v, 'approvals')}>{v.number || `${gaTypeLabel(v.voucher_type)} · waiting`}</LinkText> },
    ...bookCol,
    { key: 'voucher_date', label: 'Date', render: v => gaDayText(v.voucher_date) },
    { key: 'narration', label: 'Narration', render: v => <span className="text-xs text-[#6E6E73]">{v.narration || '—'}</span> },
    { key: 'total_paise', label: 'Amount', align: 'right', render: v => <span className="font-semibold tabular-nums">{gaFormatINR(v.total_paise)}</span> },
    { key: 'created_by', label: 'Made by' },
    { key: 'submitted_at', label: 'Waiting since', render: v => <span className="text-xs text-[#6E6E73]">{gaAgoText(v.submitted_at)}</span> },
  ];
  const rejectedCols = [
    { key: 'voucher_type', label: 'Draft', card: 'title', render: v => <LinkText onClick={() => openVoucher(v, 'drafts')}>{`${gaTypeLabel(v.voucher_type)} draft #${v.id}`}</LinkText> },
    ...bookCol,
    { key: 'voucher_date', label: 'Date', render: v => gaDayText(v.voucher_date) },
    { key: 'total_paise', label: 'Amount', align: 'right', render: v => <span className="tabular-nums">{gaFormatINR(v.total_paise)}</span> },
    { key: 'last_reject_reason', label: 'Why it came back', render: v => <span className="text-sm text-red-700">{v.last_reject_reason}</span> },
    { key: 'last_rejected_by', label: 'By' },
  ];
  const complianceCols = [
    { key: 'title', label: 'Item', card: 'title', render: c => <LinkText onClick={() => openRecord('compliance_item', c.id, c.book_id)}>{c.title}</LinkText> },
    ...bookCol,
    { key: 'period_key', label: 'Period' },
    { key: 'due_on', label: 'Due', render: c => <span className={today && c.due_on < today ? 'font-semibold text-red-600' : ''}>{gaDayText(c.due_on)}</span> },
    { key: 'status', label: 'Status', render: c => <span className="text-xs text-[#6E6E73]">{String(c.status).replace(/_/g, ' ')}</span> },
  ];
  const commentCols = [
    { key: 'author', label: 'Who', card: 'title' },
    { key: 'body', label: 'Said', sortable: false, render: c => <span className="line-clamp-2 text-sm text-[#1D1D1F]">{c.body}</span> },
    { key: 'record', label: 'On', sortable: false, render: c => <LinkText onClick={() => openRecord(c.record.entity, c.record.id, c.book_id)}>{c.record.label}</LinkText> },
    ...bookCol,
    { key: 'created_at', label: 'When', render: c => <span className="text-xs text-[#6E6E73]">{gaAgoText(c.created_at)}</span> },
  ];
  const threadCols = [
    { key: 'record', label: 'Record', card: 'title', sortValue: t => t.record?.label ?? '', render: t => (
      <div className="min-w-0"><LinkText onClick={() => openRecord(t.entity, t.entity_id, book.id)}>{t.record.label}</LinkText>
        <div className="text-[11px] text-[#86868B]">{gaRecordLabel(t.entity)}</div></div>) },
    { key: 'comments', label: 'Comments', align: 'right', render: t => <span className="tabular-nums">{t.comments}</span> },
    { key: 'people', label: 'People', align: 'right', render: t => <span className="tabular-nums">{t.people}</span> },
    { key: 'last_body', label: 'Last word', sortable: false, render: t => <span className="line-clamp-2 text-sm"><span className="font-semibold">{t.last_author}</span>: {t.last_body}</span> },
    { key: 'last_at', label: 'When', render: t => <span className="text-xs text-[#6E6E73]">{gaAgoText(t.last_at)}</span> },
  ];
  const docCols = [
    { key: 'file_name', label: 'File', card: 'title', render: d => (gaDocPreview(d.mime)
      ? <LinkText onClick={() => setLook(d)}>{d.file_name}</LinkText> : <span className="font-semibold">{d.file_name}</span>) },
    { key: 'kind', label: 'Kind', render: d => gaDocKindLabel(d.kind) },
    { key: 'size_bytes', label: 'Size', align: 'right', render: d => <span className="tabular-nums">{gaSizeText(d.size_bytes)}</span> },
    { key: 'records', label: 'On', sortable: false, render: d => (d.records.length ? (
      <div className="flex flex-wrap gap-x-2 gap-y-0.5">{d.records.map(r => (
        <LinkText key={`${r.entity}:${r.id}`} onClick={() => (r.entity === 'voucher' ? openVoucher({ id: r.id, book_id: book.id }) : openRecord(r.entity, r.id, book.id, 'documents'))}>{r.label}</LinkText>
      ))}</div>) : <span className="text-xs text-[#86868B]">on no record</span>) },
    { key: 'uploaded_at', label: 'Uploaded', render: d => <span className="text-xs text-[#6E6E73]">{d.uploaded_by ?? '—'} · {gaAgoText(d.uploaded_at)}</span> },
    { key: '_actions', label: '', card: 'actions', render: d => <div className="flex justify-end"><Button size="sm" variant="secondary" onClick={() => download(d)}><Download size={13} /> Download</Button></div> },
  ];

  const rowLit = t => (t.id === lit ? 'bg-[#E1EFFF]/60' : '');
  const waitingEmpty = data && !data.tasks.length && !data.approvals.length && !data.rejected.length && !data.compliance.length && !data.comments.length;
  const views = [
    { key: 'waiting', label: 'Waiting for me', count: data ? counts.tasks + counts.approvals + counts.rejected || null : null },
    { key: 'threads', label: 'Comment threads' },
    { key: 'documents', label: 'Documents' },
    { key: 'gave', label: 'Tasks I gave', count: data?.assigned?.length || null },
  ];
  const drawerBook = gaBookOf(me.books, recBook) ?? book;

  return (
    <div>
      <PageHeader title="My work" subtitle={`${me.user?.name ?? 'You'} · what is waiting for you${many ? ', across your books' : ''}`}
        actions={people.length ? <Button onClick={() => setGiving(true)}><Plus size={14} /> New task</Button> : null} />

      {here?.reviewer && (
        <p className="mb-3 rounded-2xl bg-[#E1EFFF]/70 px-4 py-2.5 text-sm text-[#0064D2]">
          You read {book.name} as {here.title || 'an outside reviewer'}: open any record to comment on it or download its documents. Nothing you do
          here changes the books.
        </p>
      )}
      {here?.limited && (
        <p className="mb-3 rounded-2xl bg-[#1D1D1F]/[0.04] px-4 py-2.5 text-sm text-[#6E6E73]">
          Your access to {book.name} is limited to some departments: you see their vouchers and budgets, and the tasks and comments on them.
        </p>
      )}
      {here?.expires_on && <p className="mb-3 text-xs text-[#86868B]">Your access to {book.name} runs until {gaDayText(here.expires_on)}.</p>}

      {work.failed && !data && (
        <div className="mb-3 flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-medium text-red-700">
          Couldn't load what is waiting for you. <Button size="sm" variant="secondary" className="ml-auto" onClick={work.reload}>Retry</Button>
        </div>
      )}

      <KpiRow cols={5}>
        <KpiCard compact icon={ListChecks} tone={counts.overdue ? 'bad' : counts.tasks ? 'warn' : 'neutral'} label="Tasks for me"
          value={data ? counts.tasks : '—'} sub={data ? (counts.overdue ? `${counts.overdue} overdue` : 'none overdue') : ' '} />
        <KpiCard compact icon={Hourglass} tone={counts.approvals ? 'warn' : 'neutral'} label="To approve" value={data ? counts.approvals : '—'} sub="entries waiting for you" />
        <KpiCard compact icon={Undo2} tone={counts.rejected ? 'bad' : 'neutral'} label="Sent back" value={data ? counts.rejected : '—'} sub="your drafts to correct" />
        <KpiCard compact icon={ClipboardList} tone={counts.compliance ? 'info' : 'neutral'} label="Compliance" value={data ? counts.compliance : '—'} sub="yours, due within 30 days" />
        <KpiCard compact icon={MessageSquare} tone={counts.comments ? 'info' : 'neutral'} label="Comments" value={data ? counts.comments : '—'} sub="on your records, 30 days" />
      </KpiRow>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_13rem]">
        <div className="min-w-0 space-y-3">
          <SubTabs views={views} active={view} onChange={go} />

          {view === 'waiting' && (!data ? (
            <p className="py-12 text-center text-sm text-[#86868B]">{work.failed ? '' : 'Loading…'}</p>
          ) : waitingEmpty ? (
            <div className="ci-form-panel text-center text-sm text-[#6E6E73]">Nothing is waiting for you. Tasks, approvals and comments for you appear here as they come.</div>
          ) : (
            <>
              {data.tasks.length > 0 && <Section title="Tasks for you" icon={ListChecks} count={data.tasks.length}>
                <DataTable dense rows={data.tasks} columns={taskCols(true)} getRowId={t => t.id} rowClass={rowLit} defaultSort={{ key: 'due_on', dir: 'asc' }} serialNumber={false} />
              </Section>}
              {data.approvals.length > 0 && <Section title="Waiting for your approval" icon={Hourglass} count={data.approvals.length}>
                <DataTable dense rows={data.approvals} columns={approvalCols} getRowId={v => v.id} onRowClick={v => openVoucher(v, 'approvals')} defaultSort={{ key: 'submitted_at', dir: 'asc' }} serialNumber={false} />
              </Section>}
              {data.rejected.length > 0 && <Section title="Sent back to you" icon={Undo2} count={data.rejected.length}>
                <DataTable dense rows={data.rejected} columns={rejectedCols} getRowId={v => v.id} onRowClick={v => openVoucher(v, 'drafts')} defaultSort={{ key: 'voucher_date', dir: 'desc' }} serialNumber={false} />
              </Section>}
              {data.compliance.length > 0 && <Section title="Compliance items you own" icon={ClipboardList} count={data.compliance.length}>
                <DataTable dense rows={data.compliance} columns={complianceCols} getRowId={c => c.id} defaultSort={{ key: 'due_on', dir: 'asc' }} serialNumber={false} />
              </Section>}
              {data.comments.length > 0 && <Section title="New comments on your records" icon={MessageSquare} count={data.comments.length}>
                <DataTable dense rows={data.comments} columns={commentCols} getRowId={c => c.id} onRowClick={c => openRecord(c.record.entity, c.record.id, c.book_id)} defaultSort={{ key: 'created_at', dir: 'desc' }} serialNumber={false} />
              </Section>}
            </>
          ))}

          {view === 'threads' && (
            <div className="ci-form-panel">
              <p className="mb-2 text-xs text-[#6E6E73]">Every record of {book.name} that has comments, the newest conversation first. Open one to read it and answer.</p>
              <DataTable dense rows={threads.data?.threads ?? []} columns={threadCols} getRowId={t => `${t.entity}:${t.entity_id}`}
                onRowClick={t => openRecord(t.entity, t.entity_id, book.id)} defaultSort={{ key: 'last_at', dir: 'desc' }} serialNumber={false}
                empty={threads.failed ? "Couldn't load the threads." : threads.data
                  ? (here?.limited ? 'No one has commented on a record of your departments yet.' : `No one has commented on a record of ${book.name} yet.`) : 'Loading…'} />
            </div>
          )}

          {view === 'documents' && (
            <div className="ci-form-panel">
              <p className="mb-2 text-xs text-[#6E6E73]">The files kept in {book.name}, newest first, with the records each is attached to.</p>
              {docs.data?.truncated && <p className="mb-2 text-xs text-amber-700">Showing the newest 500 documents.</p>}
              <DataTable dense rows={docs.data?.documents ?? []} columns={docCols} getRowId={d => d.id} defaultSort={{ key: 'uploaded_at', dir: 'desc' }} serialNumber={false}
                empty={docs.failed ? "Couldn't load the documents." : docs.data
                  ? (here?.limited ? 'No document is attached to a record of your departments yet.' : `No document is kept in ${book.name} yet.`) : 'Loading…'} />
            </div>
          )}

          {view === 'gave' && (
            <div className="ci-form-panel">
              <DataTable dense rows={data?.assigned ?? []} columns={taskCols(false)} getRowId={t => t.id} rowClass={rowLit} defaultSort={{ key: 'due_on', dir: 'asc' }} serialNumber={false}
                empty={data ? 'No task you gave is open.' : 'Loading…'} />
            </div>
          )}
          <KeyBar bindings={keys} extra={<span className="inline-flex items-center gap-1"><FileText size={11} aria-hidden /> a name opens it</span>} />
        </div>
        <ActionRail bindings={keys} title="My work" />
      </div>

      <RecordDrawer open={Boolean(rec)} onClose={closeRecord} book={drawerBook} books={me.books} entity={rec?.entity} entityId={rec?.id} tab={panelTab} onTab={setPanelTab} />
      {giving && <GiveTask book={book} people={people} onClose={() => setGiving(false)} onDone={async () => { setGiving(false); await work.reload(); }} />}
      {cancelling && <CancelTask task={cancelling} onClose={() => setCancelling(null)} onDone={async () => { setCancelling(null); await work.reload(); }} />}
      {look && (
        <Modal open wide onClose={() => setLook(null)} title={look.file_name}
          footer={<><Button variant="secondary" onClick={() => download(look)}><Download size={13} /> Download</Button><Button onClick={() => setLook(null)}>Close</Button></>}>
          <Look doc={look} onClose={() => setLook(null)} />
        </Modal>
      )}
    </div>
  );
}
