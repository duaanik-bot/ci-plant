// RecordDrawer: the people around one record of the books, in the shell's right-side drawer (S9 Drawer; master design §8.7): its
// comments, its tasks, its documents and its history (the edit log, version by version). RecordPanel opens it from any record; My work
// opens it for a record found there (?record=<entity>:<id>).
//
//   <RecordDrawer open={open} onClose={close} book={book} entity="voucher" entityId={12} tab="comments" onTab={setTab} panel={panel} />
//
//   panel   the record's read (useRecordPanel), when the caller already holds it; otherwise the drawer asks for it itself
//   tab     'comments' | 'tasks' | 'documents' | 'history', and onTab(tab) to move between them
//
// What a login may do is the server's answer (`can`, and each task's and document's own): the outside reviewers (an auditor, the
// external CA) comment and download and change nothing, and are told so in one line. Keys, shown on screen: Esc closes (only the drawer:
// a dialog under it stays), Alt+Q opens the history (Tally's Edit log), Alt+M the share menu, Ctrl+M and Ctrl+Alt+W share the record by
// the person's own mail or WhatsApp (nothing is sent by General Accounting), and in each tab Ctrl+A accepts what it is writing.
// Client code: no Object.hasOwn, no .at(); the one overlay is the shared Drawer (the share menu is the drawer's own popover).
import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Clock3, FileText, Link2, Mail, MessageSquare, Send, Share2, XCircle } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, Field, Input, SubTabs, Textarea, useToast } from '../../ui.jsx';
import Drawer from '../shell/Drawer.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import { Kbd } from '../shell/GaMenu.jsx';
import { gaMailtoUrl, gaWhatsAppUrl } from '../shell/model.js';
import useNoAnswer from '../useNoAnswer.js';
import useRecordPanel from './useRecordPanel.js';
import DocumentsTab from './DocumentsTab.jsx';
import HistoryTab from './HistoryTab.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaKeyLabel } from '../../../lib/general-accounting/keymatch.js';
import { gaBookOf } from '../../../lib/general-accounting/book.js';
import {
  GA_COMMENT_MAX, GA_TASK_STATUS, GA_TASK_TITLE_MAX, gaAgoText, gaRecordLabel, gaRecordNoun, gaShareTitle, gaTaskDue,
} from '../../../lib/general-accounting/collab.js';

export const GA_RECORD_TABS = Object.freeze(['comments', 'tasks', 'documents', 'history']);

// The address of a record, for a share: the app's own, which opens only for a login that may see the record.
export const gaRecordHref = path => (typeof window === 'undefined' ? path : `${window.location.origin}${path}`);

// Share a record: e-mail (the person's own mail program), WhatsApp (wa.me, their own app), or copy the link. Nothing is sent from here.
export function gaShareActions({ record, book, toast }) {
  const title = gaShareTitle({ label: record?.label, entity: record?.entity, bookName: book?.name });
  const url = gaRecordHref(record?.path ?? '/general-accounting');
  return {
    mail: () => { window.location.assign(gaMailtoUrl(title, url)); },
    whatsapp: () => { window.open(gaWhatsAppUrl(title, url), '_blank', 'noopener,noreferrer'); },
    copy: () => {
      if (!navigator.clipboard?.writeText) { toast.info(url); return; }
      navigator.clipboard.writeText(url).then(() => toast.success('Link copied'), () => toast.error("The link couldn't be copied."));
    },
  };
}

// The share menu: a small popover under (or, in a strip at the foot of a dialog, over) its button. It is the drawer's or the strip's
// own, not a portal: the one who opened it closes it on Esc first (RecordDrawer, RecordPanel), so an Esc never reaches the drawer or
// the dialog beneath it. `open` / `setOpen` make it controlled; a click outside closes it.
export function ShareMenu({ record, book, size = 'sm', open: shown, setOpen: setShown, up = false }) {
  const toast = useToast();
  const [own, setOwn] = useState(false);
  const open = shown ?? own;
  const setOpen = setShown ?? setOwn;
  const box = useRef(null);
  const share = gaShareActions({ record, book, toast });
  useEffect(() => {
    if (!open) return undefined;
    const away = e => { if (!box.current?.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open, setOpen]);
  const pick = run => () => { setOpen(false); run(); };
  const items = [
    { key: 'mail', label: 'E-mail a link', keys: 'Ctrl+M', icon: Mail, run: share.mail },
    { key: 'whatsapp', label: 'WhatsApp a link', keys: 'Ctrl+Alt+W', icon: Send, run: share.whatsapp },
    { key: 'copy', label: 'Copy the link', keys: null, icon: Link2, run: share.copy },
  ];
  return (
    <span ref={box} className="relative inline-flex">
      <Button type="button" variant="secondary" size={size} onClick={() => setOpen(o => !o)} repeatable aria-haspopup="menu" aria-expanded={open}
        aria-label="Share this record (Alt+M)">
        <Share2 size={13} /> Share <Kbd>{gaKeyLabel('Alt+M')}</Kbd>
      </Button>
      {open && (
        <span role="menu" aria-label="Share this record"
          className={`absolute right-0 z-20 ${up ? 'bottom-full mb-1.5' : 'top-full mt-1.5'} flex w-[270px] flex-col rounded-2xl border border-white/75 bg-white/95 p-1.5 shadow-lift backdrop-blur-2xl`}>
          {items.map(it => (
            <button key={it.key} type="button" role="menuitem" onClick={pick(it.run)}
              className="flex items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs font-semibold text-[#1D1D1F] hover:bg-[#1D1D1F]/[0.05]">
              <it.icon size={13} className="text-slate-400" aria-hidden /> <span className="flex-1 whitespace-nowrap">{it.label}</span>
              {it.keys && <Kbd>{gaKeyLabel(it.keys)}</Kbd>}
            </button>
          ))}
          <span className="px-2.5 pb-1 pt-1.5 text-[10px] text-[#86868B]">Opens your own mail or WhatsApp. Nothing is sent from here.</span>
        </span>
      )}
    </span>
  );
}

// The first letter of a name, for the round mark beside a comment.
const initialOf = name => (String(name ?? '').trim()[0] ?? '?').toUpperCase();

// ── Comments ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

function CommentsTab({ record, can, comments, draft, setDraft, onChanged, active }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const end = useRef(null);
  useEffect(() => { end.current?.scrollIntoView?.({ block: 'nearest' }); }, [comments.length]);
  const ready = can.comment && draft.trim() !== '' && draft.length <= GA_COMMENT_MAX;
  const post = async () => {
    if (!ready) return;
    try {
      const { comment } = await api.post(`/general-accounting/records/${record.entity}/${record.id}/comments`, { body: draft });
      setDraft('');
      if (!comment.repeated) toast.success('Comment added');
      await onChanged();
    } catch (e) { noAnswer(e); }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Post the comment', run: post, inInputs: true, when: () => ready }], { scope: 'Record comments', enabled: active });
  return (
    <div className="flex flex-col gap-3">
      {comments.length === 0 ? (
        <p className="rounded-xl bg-[#1D1D1F]/[0.03] px-3 py-3 text-sm text-[#6E6E73]">No comments on this {gaRecordNoun(record.entity)} yet.</p>
      ) : (
        <ol className="space-y-3">
          {comments.map(c => (
            <li key={c.id} className="flex gap-2.5">
              <span aria-hidden className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#E1EFFF] text-[11px] font-bold text-[#0064D2]">
                {initialOf(c.author)}
              </span>
              <div className="min-w-0 flex-1 rounded-2xl border border-[#1D1D1F]/[0.06] bg-white/70 px-3 py-2">
                <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
                  <span className="font-semibold text-[#1D1D1F]">{c.author}</span>
                  <span className="text-[#86868B]" title={String(c.created_at)}>{gaAgoText(c.created_at)}</span>
                </div>
                <p className="mt-0.5 whitespace-pre-wrap break-words text-sm text-[#1D1D1F]">{c.body}</p>
              </div>
            </li>
          ))}
          <li ref={end} aria-hidden />
        </ol>
      )}
      {can.comment && (
        <div className="rounded-2xl border border-[#1D1D1F]/[0.08] bg-white/60 p-3">
          <Field label="Add a comment" hint="A comment is never edited or deleted: add another to correct one.">
            <Textarea value={draft} maxLength={GA_COMMENT_MAX} rows={3} placeholder={`Write to the people on this ${gaRecordNoun(record.entity)}…`}
              onChange={e => setDraft(e.target.value)} />
          </Field>
          <div className="mt-2 flex items-center justify-end gap-2">
            <span className="text-[11px] text-[#86868B]">{draft.length > GA_COMMENT_MAX - 200 ? `${GA_COMMENT_MAX - draft.length} characters left` : ''}</span>
            <Button size="sm" onClick={post} disabled={!ready}><MessageSquare size={13} /> Post comment <Kbd>{gaKeyLabel('Ctrl+A')}</Kbd></Button>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Tasks ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const selectCls = 'h-10 w-full rounded-xl border border-[#1D1D1F]/[0.10] bg-white/75 px-3 text-sm font-medium text-[#1D1D1F] outline-none focus:border-[#0A84FF] focus:ring-[3px] focus:ring-[#0A84FF]/25';

// A task's row: what, for whom, by when, by whom, and the two things that can be done to it, each asking first.
function TaskRow({ task, today, onChanged }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const [closing, setClosing] = useState(null);     // 'done' | 'cancel'
  const [note, setNote] = useState('');
  const due = gaTaskDue(task, today);
  const send = async () => {
    try {
      if (closing === 'done') await api.post(`/general-accounting/tasks/${task.id}/done`, { note: note.trim() || null });
      else await api.post(`/general-accounting/tasks/${task.id}/cancel`, { reason: note });
      toast.success(closing === 'done' ? 'Task done' : 'Task cancelled');
      setClosing(null);
      setNote('');
      await onChanged();
    } catch (e) { noAnswer(e); await onChanged(); }
  };
  const tone = task.status === 'done' ? 'text-emerald-700 bg-emerald-50' : task.status === 'cancelled' ? 'text-gray-500 bg-gray-100' : 'text-[#0064D2] bg-[#E1EFFF]';
  return (
    <li className="rounded-2xl border border-[#1D1D1F]/[0.06] bg-white/70 px-3 py-2.5">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`text-sm font-semibold ${task.status === 'cancelled' ? 'text-gray-400 line-through' : 'text-[#1D1D1F]'}`}>{task.title}</span>
            <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${tone}`}>{GA_TASK_STATUS[task.status] ?? task.status}</span>
          </div>
          {task.details && <p className="mt-0.5 whitespace-pre-wrap text-xs text-[#6E6E73]">{task.details}</p>}
          <p className="mt-1 text-xs text-[#6E6E73]">
            For <span className="font-semibold text-[#1D1D1F]">{task.assignee}</span> · from {task.created_by}
            {' · '}<span className={due.overdue ? 'font-semibold text-red-600' : due.soon ? 'font-semibold text-amber-700' : ''}>{due.text}</span>
            {task.closed_by && task.status !== 'open' ? ` · ${task.status === 'done' ? 'done' : 'cancelled'} by ${task.closed_by}` : ''}
          </p>
        </div>
        {task.status === 'open' && (task.can?.done || task.can?.cancel) && !closing && (
          <div className="flex shrink-0 gap-1">
            {task.can.done && <Button size="sm" variant="secondary" onClick={() => setClosing('done')}><CheckCircle2 size={13} /> Done</Button>}
            {task.can.cancel && <Button size="sm" variant="ghost" onClick={() => setClosing('cancel')}><XCircle size={13} /> Cancel</Button>}
          </div>
        )}
      </div>
      {closing && (
        <div className="mt-2 flex flex-wrap items-end gap-2 rounded-xl bg-[#1D1D1F]/[0.03] p-2">
          <div className="min-w-[12rem] flex-1">
            <Input autoFocus value={note} maxLength={500} onChange={e => setNote(e.target.value)}
              placeholder={closing === 'done' ? 'A note, if there is one' : 'Why is it cancelled? (required)'} aria-label={closing === 'done' ? 'Note' : 'Reason'} />
          </div>
          <Button size="sm" onClick={send} disabled={closing === 'cancel' && !note.trim()}>{closing === 'done' ? 'Mark done' : 'Cancel the task'}</Button>
          <Button size="sm" variant="ghost" onClick={() => { setClosing(null); setNote(''); }}>Keep it</Button>
        </div>
      )}
    </li>
  );
}

function TasksTab({ record, can, tasks, people, today, onChanged, active }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const [form, setForm] = useState({ title: '', assignee: '', due: '', details: '' });
  const [problem, setProblem] = useState('');
  const set = (key, value) => setForm(f => ({ ...f, [key]: value }));
  const ready = can.assign && form.title.trim() !== '' && form.assignee !== '';
  const give = async () => {
    if (!ready) return;
    setProblem('');
    try {
      const out = await api.post('/general-accounting/tasks', {
        entity: record.entity, entity_id: record.id, title: form.title, details: form.details || null, assignee_id: Number(form.assignee), due_on: form.due || null,
      });
      toast.success(`Task given to ${out.task.assignee}`);
      for (const w of out.warnings ?? []) toast.info(w);
      setForm({ title: '', assignee: '', due: '', details: '' });
      await onChanged();
    } catch (e) { noAnswer(e); if (Number.isInteger(e?.status)) setProblem(e.message); }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Give the task', run: give, inInputs: true, when: () => ready }], { scope: 'Record tasks', enabled: active });
  const open = tasks.filter(t => t.status === 'open');
  const closed = tasks.filter(t => t.status !== 'open');
  return (
    <div className="flex flex-col gap-3">
      {tasks.length === 0 ? (
        <p className="rounded-xl bg-[#1D1D1F]/[0.03] px-3 py-3 text-sm text-[#6E6E73]">No tasks on this {gaRecordNoun(record.entity)}.</p>
      ) : (
        <ol className="space-y-2">{[...open, ...closed].map(t => <TaskRow key={t.id} task={t} today={today} onChanged={onChanged} />)}</ol>
      )}
      {can.assign && (
        <div className="rounded-2xl border border-[#1D1D1F]/[0.08] bg-white/60 p-3">
          <div className="mb-2 text-[10px] font-bold uppercase tracking-wide text-[#86868B]">Give a task</div>
          <div className="grid gap-2 sm:grid-cols-2">
            <Field label="What is to be done" required className="sm:col-span-2">
              <Input value={form.title} maxLength={GA_TASK_TITLE_MAX} onChange={e => set('title', e.target.value)} placeholder="Attach the e-way bill" />
            </Field>
            <Field label="For" required>
              <select className={selectCls} value={form.assignee} onChange={e => set('assignee', e.target.value)}>
                <option value="">Choose someone…</option>
                {people.map(p => (
                  <option key={p.id} value={p.id}>{p.name}{p.title ? ` — ${p.title}` : ''}{p.limited ? ' (some departments)' : ''}</option>
                ))}
              </select>
            </Field>
            <Field label="Due" hint="Optional">
              <Input type="date" value={form.due} onChange={e => set('due', e.target.value)} />
            </Field>
            <Field label="Details" hint="Optional" className="sm:col-span-2">
              <Textarea value={form.details} maxLength={2000} rows={2} onChange={e => set('details', e.target.value)} />
            </Field>
          </div>
          {problem && <p className="mt-1 text-[11px] text-red-600">{problem}</p>}
          <div className="mt-2 flex justify-end">
            <Button size="sm" onClick={give} disabled={!ready}><Clock3 size={13} /> Give task <Kbd>{gaKeyLabel('Ctrl+A')}</Kbd></Button>
          </div>
        </div>
      )}
    </div>
  );
}

// ── The drawer ────────────────────────────────────────────────────────────────────────────────────────────────────────────

export default function RecordDrawer({ open, onClose, book: shown, books = null, entity, entityId, tab = 'comments', onTab, panel: given = null, drafts = null }) {
  const toast = useToast();
  const own = useRecordPanel(entity, entityId, { enabled: open && !given });
  const panel = given ?? own;
  const [ownDraft, setOwnDraft] = useState('');
  const draft = drafts?.comment ?? ownDraft;
  const setDraft = drafts?.setComment ?? setOwnDraft;
  const mark = useRef(null);
  const data = panel.data;
  const record = data?.record;
  const can = data?.can ?? {};
  // The record's own book: a link opened from My work may name a record of another of the login's books (`books`, the shell's list).
  const book = (books && record ? gaBookOf(books, record.book_id) : null) ?? shown;
  const share = record ? gaShareActions({ record, book, toast }) : null;

  // Esc closes the drawer only while it is the top layer: a picker or a dialog opened over it closes first. Taken here (the innermost
  // keys win), so the dialog beneath — the voucher's own — never hears it.
  const onTop = () => {
    const mine = mark.current?.closest('[data-ci-overlay]');
    const layers = [...document.querySelectorAll('[data-ci-overlay]:not(.ci-select-dock)')];
    return Boolean(mine) && layers[layers.length - 1] === mine;
  };
  const go = next => { if (GA_RECORD_TABS.includes(next)) onTab?.(next); };
  const [sharing, setSharing] = useState(false);
  useEffect(() => { if (!open) setSharing(false); }, [open]);
  const keys = [
    // Esc closes the share menu first, then the drawer.
    { key: 'Esc', label: 'Close', run: () => (sharing ? setSharing(false) : onClose()), inInputs: true, when: onTop, bar: true },
    { key: 'Alt+Q', label: 'History', run: () => go('history'), inInputs: true, bar: true },
    { key: 'Alt+M', label: 'Share', run: () => setSharing(s => !s), inInputs: true, bar: true, when: () => Boolean(record) },
    { key: 'Ctrl+M', label: 'E-mail a link', run: () => { setSharing(false); share?.mail(); }, inInputs: true, when: () => Boolean(share), show: false },
    { key: 'Ctrl+Alt+W', label: 'WhatsApp a link', run: () => { setSharing(false); share?.whatsapp(); }, inInputs: true, when: () => Boolean(share), show: false },
  ];
  useGaHotkeys(keys, { scope: 'Record', enabled: open });

  if (!open) return null;
  const counts = {
    comments: data?.comments?.length ?? null,
    tasks: data ? data.tasks.filter(t => t.status === 'open').length : null,
    documents: data?.documents?.length ?? null,
  };
  const views = [
    { key: 'comments', label: 'Comments', count: counts.comments || null },
    { key: 'tasks', label: 'Tasks', count: counts.tasks || null },
    { key: 'documents', label: 'Documents', count: counts.documents || null },
    { key: 'history', label: 'History' },
  ];
  // The drawer's own layer (z-50), not 'nested': every overlay of the ERP is a portal on <body>, and layers of one height stack in the
  // order they open, so the drawer sits over the dialog it was opened from (the voucher's), and a picker or menu opened from inside
  // it (z-50, a portal of its own) over the drawer. A nested drawer (z-90) would hide those under it.
  return (
    <Drawer open onClose={onClose} width="lg"
      title={record?.label ?? gaRecordLabel(entity)}
      subtitle={record ? `${gaRecordLabel(record.entity)} · ${book?.name ?? ''}` : 'Comments · tasks · documents · history'}
      actions={record ? <ShareMenu record={record} book={book} open={sharing} setOpen={setSharing} /> : null}
      footer={<KeyBar bindings={keys} sticky={false} />}>
      <div ref={mark} data-ga-record-drawer={`${entity}:${entityId}`}>
        {!data ? (
          <div className="py-10 text-center text-sm text-[#86868B]">
            {panel.failed === 'gone' && <p>This record isn't available to you.</p>}
            {panel.failed === 'trouble' && (
              <div className="flex flex-col items-center gap-3">
                <p className="text-red-600">Couldn't load the comments, tasks and documents.</p>
                <Button size="sm" variant="secondary" onClick={panel.reload}>Retry</Button>
              </div>
            )}
            {!panel.failed && <p>Loading…</p>}
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {can.reviewer && (
              <p className="rounded-xl bg-[#E1EFFF]/70 px-3 py-2 text-xs text-[#0064D2]">
                You read these books as an outside reviewer: you can comment and download the documents. Nothing you do here changes the books.
              </p>
            )}
            {can.scoped && (
              <p className="rounded-xl bg-[#1D1D1F]/[0.04] px-3 py-2 text-xs text-[#6E6E73]">Your access is limited to some departments: you see what is theirs.</p>
            )}
            <SubTabs views={views} active={tab} onChange={go} />
            {tab === 'comments' && <CommentsTab record={record} can={can} comments={data.comments} draft={draft} setDraft={setDraft} onChanged={panel.reload} active={open} />}
            {tab === 'tasks' && <TasksTab record={record} can={can} tasks={data.tasks} people={data.people ?? []} today={data.today} onChanged={panel.reload} active={open} />}
            {tab === 'documents' && <DocumentsTab book={book} record={record} can={can} documents={data.documents} onChanged={panel.reload} active={open} />}
            {tab === 'history' && <HistoryTab record={record} active={open} />}
            <p className="flex items-center gap-1.5 text-[11px] text-[#86868B]"><FileText size={11} aria-hidden /> Everything here is kept with the record and in the activity log.</p>
          </div>
        )}
      </div>
    </Drawer>
  );
}
