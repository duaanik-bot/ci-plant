// Compliance › Calendar: the returns and payments falling due, from the ACTIVE calendar rules and the tax profile (design §8.3).
//
//   GET  /general-accounting/compliance/calendar?book&all            the items, with their owner, documents and the profile's gaps
//   POST /general-accounting/books/:bookId/compliance/generate       rebuild the next twelve months (Alt+U)
//   PUT  /general-accounting/compliance-items/:id/status             start preparing, prepared, set aside (a reason), undo a filing
//   POST /general-accounting/compliance-items/:id/record-filed       Record as filed (F10 / Alt+A): ARN, date, evidence
//   PUT  /general-accounting/compliance-items/:id/owner              who owns it
//
// A filing is only ever recorded here: it always reads "Recorded by <name> — not confirmed by an integration". Nothing is shown as
// confirmed, because no integration is connected.
import { useEffect, useMemo, useState } from 'react';
import { CalendarClock, CheckCircle2, CircleAlert, FileClock } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, Checkbox, DataTable, Field, Input, KpiCard, KpiRow, Select, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import RecordPanel from '../RecordPanel.jsx';
import useReport from '../useReport.js';
import useFormWrite from '../useFormWrite.js';
import { LoadNotice } from '../ReportParts.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { GA_ITEM_MOVES, GA_ITEM_STATUSES, gaPeriodLabel } from '../../../lib/general-accounting/compliance.js';
import { ItemStatus, Note, useCompliance } from './parts.jsx';
import Drawer from '../shell/Drawer.jsx';
import KeyBar from '../shell/KeyBar.jsx';

const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

// "Record as filed": a modal. Ctrl+A records, Esc leaves it.
export function RecordFiledModal({ item, onClose, onDone }) {
  const { book } = useCompliance();
  const toast = useToast();
  const { problems, attempt } = useFormWrite();
  const [reference, setReference] = useState(item?.filed_reference || '');
  const [filedOn, setFiledOn] = useState(today());
  const [documentId, setDocumentId] = useState('');
  const [note, setNote] = useState('');
  const save = async () => {
    const done = await attempt(() => api.post(`/general-accounting/compliance-items/${item.id}/record-filed`,
      { reference, filed_on: filedOn, document_id: documentId || null, note: note || null }));
    if (done) { toast?.success('Recorded as filed — not confirmed by an integration'); onDone?.(); onClose(); }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Record', run: save, inInputs: true }], { scope: 'Record as filed', enabled: Boolean(item) });
  if (!item) return null;
  return (
    <Modal open onClose={onClose} title={`Record as filed · ${item.title}`}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel (Esc)</Button><Button onClick={save}>Record (Ctrl+A)</Button></>}>
      <div className="space-y-3">
        <Note>Filed on the government portal? Record its acknowledgement here. It will read “Recorded by you — not confirmed by an
          integration”: General Accounting files nothing itself and confirms nothing without a connected integration.</Note>
        <Field label="Acknowledgement (ARN, or the acknowledgement number)" required hint={problems.reference}>
          <Input autoFocus value={reference} onChange={e => setReference(e.target.value)} placeholder="e.g. AA0312270000123" />
        </Field>
        <Field label="Filed on" required hint={problems.filed_on}><Input type="date" value={filedOn} onChange={e => setFiledOn(e.target.value)} /></Field>
        <Field label="Evidence: a document of these books (its id), if one was uploaded" hint={problems.document_id || 'Upload the acknowledgement in the record panel, then give its number here.'}>
          <Input inputMode="numeric" value={documentId} onChange={e => setDocumentId(e.target.value.replace(/[^0-9]/g, ''))} />
        </Field>
        <Field label="Note"><Textarea value={note} onChange={e => setNote(e.target.value)} /></Field>
        {problems.form && <p className="text-sm font-medium text-red-600">{problems.form}</p>}
        <p className="text-xs text-slate-400">Book: {book?.name}</p>
      </div>
    </Modal>
  );
}

function MoveModal({ item, to, onClose, onDone }) {
  const toast = useToast();
  const { problems, attempt } = useFormWrite();
  const [note, setNote] = useState('');
  const needsNote = to === 'not_applicable' || item.status === 'filed_outside';
  const save = async () => {
    if (await attempt(() => api.put(`/general-accounting/compliance-items/${item.id}/status`, { status: to, note: note || null }))) {
      toast?.success(GA_ITEM_STATUSES[to]);
      onDone?.();
      onClose();
    }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Accept', run: save, inInputs: true }], { scope: 'Move an item' });
  return (
    <Modal open onClose={onClose} title={`${item.title} → ${GA_ITEM_STATUSES[to]}`}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel (Esc)</Button><Button onClick={save}>Accept (Ctrl+A)</Button></>}>
      <Field label={needsNote ? 'Why? (required)' : 'Note (optional)'} hint={problems.note}>
        <Textarea autoFocus value={note} onChange={e => setNote(e.target.value)} />
      </Field>
      {problems.form && <p className="mt-2 text-sm font-medium text-red-600">{problems.form}</p>}
    </Modal>
  );
}

function ItemDrawer({ item, owners, onClose, onChanged, onRecord }) {
  const { book, can } = useCompliance();
  const toast = useToast();
  const [move, setMove] = useState(null);
  const mayAct = can('compliance');
  const setOwner = async userId => {
    try { await api.put(`/general-accounting/compliance-items/${item.id}/owner`, { user_id: userId || null }); toast?.success('Owner set'); onChanged(); } catch { /* api.js said why */ }
  };
  return (
    <Drawer open onClose={onClose} title={item.title} subtitle={`${item.kind} · ${gaPeriodLabel(item.period_key)} · due ${item.due_on}`}
      footer={mayAct ? (
        <>
          {(GA_ITEM_MOVES[item.status] || []).map(to => (
            <Button key={to} size="sm" variant="secondary" onClick={() => setMove(to)}>{to === 'prepared' && item.status === 'filed_outside' ? 'Undo the recorded filing' : GA_ITEM_STATUSES[to]}</Button>
          ))}
          {item.status !== 'not_applicable' && item.status !== 'filed_confirmed' && <Button size="sm" onClick={() => onRecord(item)}>Record as filed (F10)</Button>}
        </>
      ) : null}>
      <div className="space-y-3 text-sm">
        <div><ItemStatus item={item} /></div>
        {item.filed_text && <Note tone="quiet"><b>{item.filed_reference}</b> on {item.filed_on}. {item.filed_text}.</Note>}
        <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-1.5">
          <dt className="text-slate-500">Rule</dt><dd className="font-mono text-xs">{item.rule_key}</dd>
          <dt className="text-slate-500">Prepared</dt><dd>{item.prepared_by ? `${item.prepared_by}` : '—'}</dd>
          <dt className="text-slate-500">Documents</dt><dd>{item.documents?.length ? item.documents.map(d => d.file_name).join(', ') : '—'}</dd>
          <dt className="text-slate-500">Notes</dt><dd className="whitespace-pre-wrap">{item.notes || '—'}</dd>
        </dl>
        {mayAct && (
          <Field label="Owner">
            <Select value={item.owner_user_id ?? ''} onChange={e => setOwner(e.target.value)} options={[{ value: '', label: 'Nobody' }, ...owners.map(o => ({ value: o.id, label: o.name }))]} />
          </Field>
        )}
      </div>
      {/* the item's comments, tasks, documents and history (the collaboration slice: the acknowledgement attached here, say) */}
      <div className="mt-5"><RecordPanel book={book} entity="compliance_item" entityId={item.id} /></div>
      {move && <MoveModal item={item} to={move} onClose={() => setMove(null)} onDone={onChanged} />}
    </Drawer>
  );
}

export default function CalendarTab() {
  const { book, can, version, bump } = useCompliance();
  const toast = useToast();
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState(null);
  const [recording, setRecording] = useState(null);
  const url = `/general-accounting/compliance/calendar?${new URLSearchParams({ book: String(book.id), ...(all ? { all: '1' } : {}) })}`;
  const { data, failed, reload } = useReport(url, version);
  const ownersRead = useReport(`/general-accounting/compliance/owners?book=${book.id}`, version);
  const items = useMemo(() => data?.items ?? [], [data]);
  const openItem = open ? items.find(i => i.id === open) : null;
  useEffect(() => { if (open && data && !openItem) setOpen(null); }, [open, data, openItem]);

  const generate = async () => {
    try {
      const r = await api.post(`/general-accounting/books/${book.id}/compliance/generate`, {});
      toast?.success(`Calendar updated: ${r.created.length} added, ${r.updated.length} brought up to date, ${r.set_aside.length} set aside`);
      bump();
    } catch { /* api.js said why */ }
  };
  const nextToRecord = () => openItem ?? items.find(i => ['prepared', 'in_preparation', 'upcoming'].includes(i.status) && i.due_on <= today()) ?? null;
  const keys = [
    { key: 'Alt+U', label: 'Update calendar', run: generate, when: () => can('compliance'), bar: true },
    { key: 'F10', label: 'Record as filed', run: () => { const it = nextToRecord(); if (it) setRecording(it); else toast?.info('Open an item first'); }, when: () => can('compliance'), bar: true },
    { key: 'Alt+A', label: 'Update the ARN', run: () => { const it = nextToRecord(); if (it) setRecording(it); }, when: () => can('compliance') },
  ];
  useGaHotkeys(keys, { scope: 'Compliance calendar' });

  const counts = {
    overdue: items.filter(i => i.overdue).length,
    month: items.filter(i => !i.overdue && ['upcoming', 'in_preparation', 'prepared'].includes(i.status) && i.due_on <= addDays(today(), 30)).length,
    prepared: items.filter(i => i.status === 'prepared').length,
    filed: items.filter(i => i.status === 'filed_outside').length,
  };
  const columns = [
    { key: 'due_on', label: 'Due', card: 'metric', render: r => <span className={`whitespace-nowrap font-semibold tabular-nums ${r.overdue ? 'text-red-600' : ''}`}>{r.due_on}</span> },
    { key: 'title', label: 'Return or payment', card: 'title', render: r => <span className="font-medium">{r.title}</span> },
    { key: 'status', label: 'Status', render: r => <ItemStatus item={r} /> },
    { key: 'owner_name', label: 'Owner', card: 'detail', render: r => r.owner_name || <span className="text-slate-300">—</span> },
    { key: 'filed', label: 'Filed', sortable: false, card: 'detail', export: r => (r.filed_text ? `${r.filed_reference} · ${r.filed_on} · ${r.filed_text}` : ''),
      render: r => (r.filed_text ? <span className="text-xs text-slate-600"><b>{r.filed_reference}</b> · {r.filed_on}<br />{r.filed_text}</span> : <span className="text-slate-300">—</span>) },
  ];
  return (
    <div className="space-y-4">
      <KpiRow cols={4}>
        <KpiCard compact label="Overdue" value={counts.overdue} tone={counts.overdue ? 'danger' : undefined} icon={CircleAlert} />
        <KpiCard compact label="Due in 30 days" value={counts.month} icon={CalendarClock} />
        <KpiCard compact label="Prepared" value={counts.prepared} icon={FileClock} />
        <KpiCard compact label="Recorded as filed" value={counts.filed} icon={CheckCircle2} sub="not confirmed by an integration" />
      </KpiRow>
      {(data?.notes || []).map(n => <Note key={n.code} tone="warn">{n.message}</Note>)}
      {data && data.active_calendar_rules === 0 && (
        <Note tone="warn">No calendar rule is active yet: review the GST and TDS return rules in Rules, then update the calendar (Alt+U).</Note>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Checkbox label="Show what is set aside (not applicable)" checked={all} onChange={e => setAll(e.target.checked)} />
        {can('compliance') && <Button size="sm" variant="secondary" onClick={generate}>Update calendar (Alt+U)</Button>}
      </div>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the calendar" onRetry={reload} />
      <DataTable columns={columns} rows={items} onRowClick={r => setOpen(r.id)} defaultSort={{ key: 'due_on', dir: 'asc' }}
        empty={data ? 'Nothing falls due in the window. Review the rules and the tax profile, then update the calendar.' : 'Loading…'}
        exportName={book.can_export ? `Compliance calendar — ${book.name}` : undefined} />
      <KeyBar bindings={keys} sticky={false} />
      {openItem && <ItemDrawer item={openItem} owners={ownersRead.data?.owners ?? []} onClose={() => setOpen(null)} onChanged={bump} onRecord={setRecording} />}
      {recording && <RecordFiledModal item={recording} onClose={() => setRecording(null)} onDone={bump} />}
    </div>
  );
}

function addDays(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
}
