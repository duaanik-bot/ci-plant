// RecordPanel: the people around a record of the books (design 2026-11-20 §8.0 item 9, §8.7; master design §3, §8.7): its comments, its
// tasks, its documents and its history, on any record — a voucher, a bill, a bank reconciliation, a compliance item, a budget, a tax
// rule, a document, a ledger, a fixed asset.
//
//   <RecordPanel book={book} entity="voucher" entityId={12} />
//
//   book      the record's own book (the shell's book shape: { id, code, name, roles, can_export, … })
//   entity    what the record is, as the audit log and ga_comments / ga_tasks / ga_links name it ('voucher', 'bill', …)
//   entityId  its id
//
// Drawn where the record is shown (the voucher's detail, a budget), it is one calm strip: how many comments, open tasks and documents
// the record has, the newest word on it, and Share. Any of them opens the record's drawer on the right (collab/RecordDrawer.jsx, in the
// shell's Drawer), over the page, which keeps its place: comments (append-only), tasks (given to someone of the book, done or cancelled),
// documents (uploaded, looked at, downloaded, attached), and the history, each version compared field by field. What the strip shows and
// the drawer offers is the server's answer for this login (GET /general-accounting/records/:entity/:id): the outside reviewers comment and
// download and change nothing, and a record the login may not see draws nothing at all. Keys: Alt+Q opens the history (Tally's Edit log),
// Alt+M the share menu; the drawer has the rest. Hidden on paper.
import { useState } from 'react';
import { History, ListChecks, MessageSquare, Paperclip } from 'lucide-react';
import { Button } from '../ui.jsx';
import RecordDrawer, { ShareMenu } from './collab/RecordDrawer.jsx';
import useRecordPanel from './collab/useRecordPanel.js';
import { Kbd } from './shell/GaMenu.jsx';
import { useGaHotkeys } from '../../lib/general-accounting/hotkeys.js';
import { gaKeyLabel } from '../../lib/general-accounting/keymatch.js';
import { gaAgoText, gaRecordNoun } from '../../lib/general-accounting/collab.js';

function Count({ icon: Icon, label, count, onClick, hint }) {
  return (
    <button type="button" onClick={onClick} title={hint}
      className="inline-flex items-center gap-1.5 rounded-full border border-[#1D1D1F]/[0.08] bg-white/70 px-2.5 py-1 text-xs font-semibold text-[#1D1D1F] transition-colors hover:border-[#0064D2]/30 hover:text-[#0064D2]">
      <Icon size={13} aria-hidden /> {label}
      {count != null && <span className="rounded-full bg-[#1D1D1F]/[0.06] px-1.5 text-[11px] tabular-nums text-[#6E6E73]">{count}</span>}
    </button>
  );
}

export default function RecordPanel({ book, entity, entityId }) {
  const panel = useRecordPanel(entity, entityId);
  const [tab, openTab] = useState(null);                // the drawer's tab, or null while it is closed
  const [comment, setComment] = useState('');           // a comment being written outlives the drawer closing
  const [sharing, setSharing] = useState(false);        // the strip's share menu
  const data = panel.data;
  const ready = Boolean(data);
  const setTab = next => { setSharing(false); openTab(next); };
  // While the drawer is closed: Alt+Q opens the history, Alt+M the share menu, and Esc closes that menu (only while it is open, so an
  // Esc otherwise goes on to the dialog the strip sits in).
  useGaHotkeys([
    { key: 'Alt+Q', label: 'History (edit log)', run: () => setTab('history'), inInputs: true },
    { key: 'Alt+M', label: 'Share this record', run: () => setSharing(s => !s), inInputs: true },
    { key: 'Esc', label: 'Close the share menu', run: () => setSharing(false), inInputs: true, when: () => sharing },
  ], { scope: 'Record panel', enabled: tab == null && ready });

  if (panel.failed === 'gone') return null;
  const noun = gaRecordNoun(entity);
  const latest = data?.comments?.length ? data.comments[data.comments.length - 1] : null;
  const openTasks = data ? data.tasks.filter(t => t.status === 'open').length : null;
  return (
    <section className="no-print rounded-2xl border border-[#1D1D1F]/[0.06] bg-white/60 px-3 py-2.5" data-ga-record={`${book?.id ?? ''}:${entity}:${entityId}`}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-[10px] font-bold uppercase tracking-wide text-[#86868B]">People on this {noun}</span>
        {panel.failed === 'trouble' && !ready ? (
          <>
            <span className="text-xs text-red-600">Couldn't load its comments, tasks and documents.</span>
            <Button size="sm" variant="secondary" onClick={panel.reload}>Retry</Button>
          </>
        ) : !ready ? (
          <span className="text-xs text-[#86868B]">Loading…</span>
        ) : (
          <>
            <Count icon={MessageSquare} label="Comments" count={data.comments.length || null} onClick={() => setTab('comments')} />
            <Count icon={ListChecks} label={openTasks ? 'Open tasks' : 'Tasks'} count={openTasks || null} onClick={() => setTab('tasks')} />
            <Count icon={Paperclip} label="Documents" count={data.documents.length || null} onClick={() => setTab('documents')} />
            <Count icon={History} label="History" onClick={() => setTab('history')} hint={`The edit log, version by version (${gaKeyLabel('Alt+Q')})`} />
            <span className="ml-auto flex items-center gap-2">
              <span className="hidden text-[11px] text-[#86868B] sm:inline"><Kbd>{gaKeyLabel('Alt+Q')}</Kbd> history</span>
              <ShareMenu record={data.record} book={book} open={sharing} setOpen={setSharing} up />
            </span>
          </>
        )}
      </div>
      {latest && (
        <button type="button" onClick={() => setTab('comments')} className="mt-1.5 block w-full truncate text-left text-xs text-[#6E6E73] hover:text-[#1D1D1F]">
          <span className="font-semibold text-[#1D1D1F]">{latest.author}</span>: {latest.body} <span className="text-[#86868B]">· {gaAgoText(latest.created_at)}</span>
        </button>
      )}
      {ready && data.can.reviewer && !latest && (
        <p className="mt-1.5 text-xs text-[#6E6E73]">You can comment on this {noun} and download its documents.</p>
      )}
      <RecordDrawer open={tab != null} onClose={() => setTab(null)} book={book} entity={entity} entityId={entityId}
        tab={tab ?? 'comments'} onTab={setTab} panel={panel} drafts={{ comment, setComment }} />
    </section>
  );
}
