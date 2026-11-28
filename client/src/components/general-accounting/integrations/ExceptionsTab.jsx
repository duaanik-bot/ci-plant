// Integrations › Exceptions (design 2026-11-20 §8.4): the ERP documents that need a person — changed or deleted since they were posted,
// failed, or waiting to be picked in review mode — and, one click away, the whole register of what every document became. Each row says
// what happened and offers only what can be done now (the server says which):
//   changed / deleted   Reverse it (the normal reversal and its approval rule; reason and date asked) · Keep the posting (reason) ·
//                       Discard the draft (a draft only)
//   failed              Run it again · Don't post it (reason)
//   waiting (review)    Draft it · Don't post it (reason)
//   not posted          Post it again
// The document number opens it in its ERP module; the entry opens the voucher.
import { useMemo, useState } from 'react';
import { api } from '../../../api.js';
import { Button, DataTable, Field, Select, useToast } from '../../ui.jsx';
import { GA_INT_LINK } from '../../../lib/general-accounting/integrations.js';
import { Chip, DocLink, LoadFailed, Money, ReasonModal, useInt, useIntData, VoucherLink } from './parts.jsx';

const VIEWS = [
  { key: 'open', label: 'Needs you' },
  { key: 'all', label: 'Every document' },
];

export default function ExceptionsTab() {
  const { book, version, bump, source, setSource } = useInt();
  const toast = useToast();
  const [view, setView] = useState('open');
  const [ask, setAsk] = useState(null);   // { link, action }
  const [busy, setBusy] = useState(null);
  const url = `/general-accounting/integrations/links?book=${book.id}${source ? `&source_type=${source}` : ''}`;
  const { data, failed, reload } = useIntData(url, version);
  const { data: catalogue } = useIntData(`/general-accounting/integrations/sources?book=${book.id}`, version);
  const rows = useMemo(() => {
    const links = data?.links ?? [];
    return view === 'open' ? links.filter(l => ['changed', 'deleted', 'failed', 'pending'].includes(l.status)) : links;
  }, [data, view]);

  const act = async (link, action, body = {}) => {
    setBusy(`${link.id}:${action}`);
    try {
      if (action === 'retry' || action === 'post') {
        const out = await api.post('/general-accounting/integrations/run', { book_id: book.id, source_type: link.source_type, source_ids: [link.source_id] });
        const item = out.items.find(i => i.source_id === link.source_id);
        toast?.success?.(`${link.doc_ref}: ${item?.message ?? item?.outcome ?? 'done'}.`);
      } else {
        const out = await api.post(`/general-accounting/integrations/links/${link.id}/${action}`, body);
        const said = { reverse: out.reversal?.status === 'posted' ? `reversed by ${out.reversal.number}` : 'reversal waiting for an Approver',
          accept: 'posting kept', ignore: 'not posted', discard: 'draft discarded' }[action];
        toast?.success?.(`${link.doc_ref}: ${said}.`);
      }
      bump();
      await reload();
    } finally { setBusy(null); }
  };

  const columns = [
    { key: 'doc_date', label: 'Date', width: 'w-[104px]', render: l => <span className="tabular-nums">{l.doc_date ?? '—'}</span> },
    { key: 'source_label', label: 'Source', render: l => <span className="text-xs font-semibold text-[#6E6E73]">{l.source_label}</span> },
    { key: 'doc_ref', label: 'Document', render: l => <DocLink url={l.doc_url}>{l.doc_ref ?? l.source_id}</DocLink>, searchValue: l => `${l.doc_ref} ${l.party ?? ''} ${l.message ?? ''}` },
    { key: 'party', label: 'Party', render: l => l.party ?? '—' },
    { key: 'amount_paise', label: 'Amount', align: 'right', render: l => <Money paise={l.amount_paise} /> },
    { key: 'status', label: 'Status', render: l => <Chip map={GA_INT_LINK} k={l.status} /> },
    { key: 'message', label: 'What happened', sortable: false, render: l => (
      <div className="max-w-[24rem] text-xs text-[#1D1D1F]">
        {l.message}
        {l.reversal && <div className="text-amber-700">A reversal of it is waiting for an Approver.</div>}
        {l.resolution && l.resolved_by && <div className="text-[#86868B]">{l.resolution === 'accepted' ? 'Kept' : l.resolution === 'ignored' ? 'Not posted' : 'Reversed'} by {l.resolved_by}{l.resolution_note ? `: ${l.resolution_note}` : ''}</div>}
      </div>
    ) },
    { key: 'voucher', label: 'Entry', sortable: false, render: l => (
      <div className="text-xs">
        <VoucherLink voucher={l.voucher} />
        {l.voucher?.reversed_by_number && <div className="text-[#86868B]">reversed by {l.voucher.reversed_by_number}</div>}
      </div>
    ) },
    { key: '_do', label: '', sortable: false, card: 'actions', render: l => (
      <div className="flex flex-wrap justify-end gap-1">
        {l.can.reverse && <Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={e => { e.stopPropagation(); setAsk({ link: l, action: 'reverse' }); }}>Reverse it</Button>}
        {l.can.accept && <Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={e => { e.stopPropagation(); setAsk({ link: l, action: 'accept' }); }}>Keep the posting</Button>}
        {l.can.discard && <Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={e => { e.stopPropagation(); act(l, 'discard'); }}>Discard the draft</Button>}
        {l.can.retry && <Button size="sm" disabled={Boolean(busy)} onClick={e => { e.stopPropagation(); act(l, 'retry'); }}>Run it again</Button>}
        {l.can.post && <Button size="sm" disabled={Boolean(busy)} onClick={e => { e.stopPropagation(); act(l, 'post'); }}>Draft it</Button>}
        {l.can.ignore && <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={e => { e.stopPropagation(); setAsk({ link: l, action: 'ignore' }); }}>Don't post it</Button>}
        {l.status === 'skipped' && (l.resolution === 'ignored' || l.resolution === 'reversed') && (
          <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={e => { e.stopPropagation(); act(l, 'post'); }}>Post it again</Button>
        )}
      </div>
    ) },
  ];

  const dialog = ask && {
    reverse: { title: `Reverse the posting of ${ask.link.doc_ref}?`, confirmLabel: 'Reverse', danger: true, withDate: true,
      intro: `${ask.link.message}. The entry is reversed by the book's reversal rule: an Approver's reversal posts at once, anyone else's waits for one. ${ask.link.status === 'changed' ? 'Once it posts, the next run posts the document as it now stands.' : ''}` },
    accept: { title: `Keep the posting of ${ask.link.doc_ref}?`, confirmLabel: 'Keep it',
      intro: `${ask.link.message}. The books keep the entry as it is, and the document as it now stands is taken as posted.` },
    ignore: { title: `Leave ${ask.link.doc_ref} unposted?`, confirmLabel: "Don't post it",
      intro: 'It stays out of the books while it says what it says now; changed at the ERP, it is looked at again.' },
  }[ask.action];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex gap-1 rounded-full bg-[#1D1D1F]/[0.05] p-1">
          {VIEWS.map(v => (
            <button key={v.key} type="button" onClick={() => setView(v.key)}
              className={`rounded-full px-3 py-1 text-sm font-semibold ${view === v.key ? 'bg-white shadow' : 'text-[#6E6E73]'}`}>{v.label}</button>
          ))}
        </div>
        <Field label="Source" className="w-60">
          <Select value={source ?? ''} onChange={e => setSource(e.target.value || null)} placeholder="Every source"
            options={[{ value: '', label: 'Every source' }, ...(catalogue?.sources ?? []).map(s => ({ value: s.type, label: s.label }))]} />
        </Field>
      </div>
      {failed && !data && <LoadFailed what="the documents" onRetry={reload} />}
      <DataTable columns={columns} rows={rows} getRowId={l => l.id} serialNumber={false} defaultSort={{ key: 'doc_date', dir: 'desc' }} searchable
        empty={!data ? 'Loading…' : view === 'open' ? 'Nothing needs you: every ERP document seen is in the books, or settled.' : 'No ERP document has been seen yet.'}
        exportName={`Integrations ${view === 'open' ? 'exceptions' : 'documents'} ${book.code}`} exportSubtitle={`${book.name} · ERP documents and their entries`} />
      {data?.truncated && <p className="text-xs text-[#86868B]">The newest 2,000 are shown.</p>}
      {ask && (
        <ReasonModal open title={dialog.title} intro={dialog.intro} confirmLabel={dialog.confirmLabel} danger={dialog.danger} withDate={dialog.withDate}
          onClose={() => setAsk(null)} onConfirm={({ reason, date }) => act(ask.link, ask.action, { reason, ...(date ? { date } : {}) })} />
      )}
    </div>
  );
}
