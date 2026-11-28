// Setup › Numbering (master design row B4; Tally's voucher type numbering): how each voucher type of the book is numbered in a financial
// year. Props: { book, can }.
//
// One job: the year's list of types, each with the numbers it makes now — the year's own series, one that runs on from an earlier year,
// or the default (CI-SV-2627-0001, today's format: nothing changes until a series is set) — the next number a posting would take, and how
// many of the year's vouchers of the type are numbered. A number is minted when a voucher posts, never before, so "next" is a preview.
// A row opens its series in a modal (master §8 item 7): prefix, suffix, the counter's width, its first number, and whether it restarts
// every 1 April or never. GST documents (sales, credit notes, debit notes) are held to CGST Rules r.46(b) / r.53(1A)(c), checked as you
// type (lib/general-accounting/core.js gaSeriesCheck, the very check the server makes); the server also refuses a series whose numbers
// could ever be another's, in any book (ga-numbering.js gaSeriesConflicts), and says which.
//
//   GET  /general-accounting/books/:id/numbering?year          the list (view)
//   POST /general-accounting/numbering-series                  set a series (admin)
//   POST /general-accounting/numbering-series/:id/remove       remove it, with a reason (admin)
//   POST /general-accounting/books/:id/numbering/carry         carry the year's yearly series into the next (admin)
//
// Keys (shown in the rail and the bar): Alt+C sets a series, Alt+N carries the year's series into the next; in the modal Ctrl+A accepts,
// Alt+D removes, Esc quits.
import { useMemo, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, DataTable, Field, Input, Select, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import { ReasonDialog } from '../VoucherDetail.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import { Chip, FieldError } from '../SetupParts.jsx';
import useFormWrite from '../useFormWrite.js';
import useNoAnswer from '../useNoAnswer.js';
import ActionRail from '../shell/ActionRail.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import { useGaCrumb } from '../shell/ModuleHeader.jsx';
import { Skeletons, useCoreRead } from './CoreParts.jsx';
import SwitchFromTally from './SwitchFromTally.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaUnsorted } from '../../../lib/general-accounting/reports.js';
import {
  GA_GST_NUMBER_MAX, GA_GST_NUMBER_RULE, GA_SERIES_RESTARTS, GA_SERIES_TYPES, gaIsGstDoc, gaSeriesCheck, gaSeriesNumber, gaSeriesTypeLabel,
} from '../../../lib/general-accounting/core.js';

const SOURCE = {
  own: { tone: 'info', label: 'Own series' },
  carried: { tone: 'amber', label: 'Runs on' },
  default: { tone: 'neutral', label: 'Default' },
};
const nextDay = day => { const t = new Date(`${day}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + 1); return t.toISOString().slice(0, 10); };

export default function NumberingSeries({ book, can }) {
  useGaCrumb('Numbering');
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const [yearId, setYearId] = useState(null);
  const url = `/general-accounting/books/${book.id}/numbering${yearId ? `?year=${yearId}` : ''}`;
  const { data, failed, reload } = useCoreRead(url);
  const [form, setForm] = useState(null);            // { type, row } the series being set or altered
  const [switching, setSwitching] = useState(false);  // the switch from Tally (own invoicing §8.11)
  const switchRead = useCoreRead(`/general-accounting/numbering-switch?book=${book.id}`);
  const mayEdit = can('admin');
  const year = data?.year ?? null;
  const next = useMemo(() => (year && data ? data.years.find(y => y.start_date === nextDay(year.end_date)) ?? null : null), [data, year]);
  const yearlyOwn = (data?.types ?? []).filter(t => t.source === 'own' && t.series?.restart === 'yearly');

  const carry = async () => {
    try {
      const done = await api.post(`/general-accounting/books/${book.id}/numbering/carry`, { from_year_id: year.id, to_year_id: next.id });
      const said = [
        done.carried.length ? `${done.carried.length} series carried into ${next.label}` : `Nothing carried into ${next.label}`,
        ...done.skipped.map(s => `${gaSeriesTypeLabel(s.voucher_type)}: ${s.reason}`),
      ];
      toast.success(said.join(' · '));
    } catch (e) { noAnswer(e); }
    await reload();
  };

  const keys = [
    mayEdit && { key: 'Alt+C', label: 'Set a series', rail: true, bar: true, when: () => Boolean(year) && !form, run: () => setForm({ type: null, row: null }) },
    mayEdit && next && { key: 'Alt+N', label: `Carry into ${next.label}`, rail: true, hint: 'Yearly series, the year moved on', when: () => yearlyOwn.length > 0 && !form, run: carry },
    mayEdit && { key: 'Alt+T', label: 'Switch from Tally', rail: true, bar: true, hint: 'The date and the three series, together', when: () => !form && !switching, run: () => setSwitching(true) },
  ].filter(Boolean);
  useGaHotkeys(keys, { scope: 'Numbering' });

  const columns = gaUnsorted([
    { key: 'label', label: 'Voucher type', card: 'title', render: r => (
      <span className="flex flex-wrap items-center gap-1.5">
        <span className="font-semibold text-[#1D1D1F]">{r.label}</span>
        {r.gst_document && <Chip tone="slate" title={GA_GST_NUMBER_RULE.says}>GST document</Chip>}
      </span>
    ) },
    { key: 'source', label: 'Numbered by', card: 'subtitle', export: r => SOURCE[r.source].label, render: r => (
      <span className="flex flex-wrap items-center gap-1.5">
        <Chip tone={SOURCE[r.source].tone}>{SOURCE[r.source].label}</Chip>
        <span className="text-xs text-[#6E6E73]">
          {r.source === 'default' && `${r.default_prefix}0001…`}
          {r.source === 'own' && `${gaSeriesNumber(r.series, r.series.start_no)}…`}
          {r.source === 'carried' && `${gaSeriesNumber(r.series, 1)}… from ${r.carried_from}`}
        </span>
      </span>
    ) },
    { key: 'restart', label: 'Restarts', card: 'detail', export: r => (r.series?.restart === 'never' ? 'Never' : 'Every 1 April'),
      render: r => <span className="whitespace-nowrap">{r.series?.restart === 'never' ? 'Never' : 'Every 1 April'}</span> },
    { key: 'next_number', label: 'Next number', card: 'metric', render: r => (
      <span className={`whitespace-nowrap font-mono text-sm ${r.next_too_long ? 'font-bold text-red-700' : 'text-[#1D1D1F]'}`} title={r.next_too_long ? `Past ${GA_GST_NUMBER_MAX} characters: set a shorter series` : 'Minted when a voucher posts'}>
        {r.next_number}
      </span>
    ) },
    { key: 'used', label: 'This year', align: 'right', card: 'detail', export: r => r.used.count, render: r => (
      r.used.count ? <span className="tabular-nums text-xs text-[#6E6E73]">{r.used.count} · last {r.used.last}</span> : <span className="text-[#C7C7CC]">—</span>
    ) },
  ]);

  return (
    <div>
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_13rem]">
        <div className="min-w-0">
          <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
            <Field label="Financial year" className="w-48">
              <Select value={year ? String(year.id) : ''} onChange={e => setYearId(e.target.value ? Number(e.target.value) : null)}
                options={(data?.years ?? []).map(y => ({ value: String(y.id), label: y.label }))} />
            </Field>
            <p className="max-w-2xl text-xs text-[#6E6E73]">
              A number is given when a voucher posts, never before. With no series set, a type keeps today&apos;s numbers
              ({book.code}-SV-{year?.short ?? '2627'}-0001). {mayEdit ? 'Open a type to set its series.' : 'Only an Admin sets a series.'}
            </p>
          </div>
          {switchRead.data?.date && (
            <p className="mb-3 rounded-xl bg-brand-50 px-3 py-2 text-xs text-[#1D1D1F]">
              General Accounting issues this book&apos;s sales invoices, credit notes and debit notes from {switchRead.data.date}: the switch from Tally.
            </p>
          )}
          <LoadNotice failed={failed} shown={Boolean(data)} what="the numbering" onRetry={reload} />
          {!data && !failed && <Skeletons rows={8} />}
          {data && !year && <p className="py-10 text-center text-sm text-[#6E6E73]">This book has no financial year yet.</p>}
          {data && year && (
            <DataTable rows={data.types} columns={columns} serialNumber={false} getRowId={r => r.voucher_type}
              onRowClick={r => (r.settable ? setForm({ type: r.voucher_type, row: r }) : toast.info('The Opening voucher keeps the default series.'))}
              rowClass={r => (r.settable ? 'cursor-pointer' : 'opacity-70')} empty="No voucher types." />
          )}
          <div className="mt-4 rounded-2xl border border-[#1D1D1F]/[0.06] bg-white/55 px-4 py-3 text-xs text-[#515154]">
            <div className="font-semibold text-[#1D1D1F]">GST document numbers</div>
            <p className="mt-0.5">{GA_GST_NUMBER_RULE.says} Every voucher number is also unique across the books, so General Accounting refuses a series whose numbers could ever be another&apos;s.</p>
            <p className="mt-1 text-[11px] text-[#86868B]">
              {GA_GST_NUMBER_RULE.title} — official text on the CBIC tax information portal, read {GA_GST_NUMBER_RULE.last_verified_on}:{' '}
              {GA_GST_NUMBER_RULE.sources.map((src, i) => (
                <a key={src} href={src} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 font-semibold text-brand-600 hover:underline">
                  {i === 0 ? 'rule 46' : 'rule 53'}<ExternalLink size={10} />{i === 0 ? ', ' : ''}
                </a>
              ))}
            </p>
          </div>
        </div>
        <ActionRail bindings={keys} title="Numbering" />
      </div>
      <KeyBar bindings={keys} />
      {switching && (
        <SwitchFromTally book={book} view={switchRead.data} onClose={() => setSwitching(false)}
          onSaved={async () => { setSwitching(false); await Promise.all([reload(), switchRead.reload()]); }} />
      )}
      {form && year && (
        <SeriesForm book={book} year={year} type={form.type} row={form.row} mayEdit={mayEdit}
          onClose={() => setForm(null)} onSaved={async () => { setForm(null); await reload(); }} onFailed={reload} />
      )}
    </div>
  );
}

// The series of one type in one year: set, altered or removed (an Admin's), or read (everyone else's).
function SeriesForm({ book, year, type: fixedType, row, mayEdit, onClose, onSaved, onFailed }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const { problems, attempt } = useFormWrite();
  const own = row?.source === 'own' ? row.series : null;
  const base = own ?? (row?.source === 'carried' ? row.series : null);
  const [form, setForm] = useState(() => ({
    type: fixedType ?? GA_SERIES_TYPES[0],
    prefix: base?.prefix ?? '', suffix: base?.suffix ?? '', width: String(base?.width ?? 4), start_no: String(own?.start_no ?? 1),
    restart: base?.restart ?? 'yearly', notes: own?.notes ?? '',
  }));
  const [removing, setRemoving] = useState(false);
  const set = patch => setForm(f => ({ ...f, ...patch }));
  const checked = gaSeriesCheck({ ...form, width: Number(form.width), start_no: Number(form.start_no) }, { type: form.type, year: year.label });
  const first = checked.problems.some(p => p.field === 'width' || p.field === 'start_no') ? null : gaSeriesNumber(checked.series, checked.series.start_no);
  const ready = mayEdit && checked.problems.length === 0;

  const save = async () => {
    if (!ready) return;
    let said = null;
    const ok = await attempt(async () => {
      said = await api.post('/general-accounting/numbering-series', {
        book_id: book.id, year_id: year.id, voucher_type: form.type, prefix: form.prefix, suffix: form.suffix,
        width: Number(form.width), start_no: Number(form.start_no), restart: form.restart, notes: form.notes,
      });
    }, { onFail: onFailed });
    if (!ok) return;
    const mid = said.warnings?.find(w => w.kind === 'mid_year');
    toast.success(`${gaSeriesTypeLabel(form.type)} of ${year.label}: next number ${said.next_number}${mid ? ` — ${mid.message}` : ''}`);
    await onSaved();
  };
  const remove = async reason => {
    try {
      await api.post(`/general-accounting/numbering-series/${own.id}/remove`, { reason });
    } catch (e) { noAnswer(e); await onFailed(); throw e; }
    toast.success(`${gaSeriesTypeLabel(form.type)} of ${year.label} is back on the default series`);
    setRemoving(false);
    await onSaved();
  };

  const keys = [
    { key: 'Ctrl+A', label: 'Accept', bar: true, inInputs: true, when: () => ready && !removing, run: () => { save(); } },
    { key: 'Alt+D', label: 'Remove', bar: true, inInputs: true, show: Boolean(own && mayEdit), when: () => Boolean(own && mayEdit) && !removing, run: () => setRemoving(true) },
    { key: 'Esc', label: 'Quit', bar: true, inInputs: true, when: () => !removing, run: onClose },
  ];
  useGaHotkeys(keys, { scope: 'Numbering series' });
  const problemOf = field => problems[field] || checked.problems.find(p => p.field === field)?.message;
  const gst = gaIsGstDoc(form.type);

  return (
    <Modal open onClose={onClose} title={`${own ? 'Alter' : 'Set'} the ${gaSeriesTypeLabel(form.type).toLowerCase()} series · ${year.label}`}
      footer={<>
        <div className="mr-auto"><KeyBar bindings={keys} sticky={false} /></div>
        {own && mayEdit && <Button variant="ghost" onClick={() => setRemoving(true)}>Remove</Button>}
        <Button variant="secondary" onClick={onClose}>{mayEdit ? 'Cancel' : 'Close'}</Button>
        {mayEdit && <Button onClick={save} disabled={!ready}>{own ? 'Save' : 'Set series'}</Button>}
      </>}>
      <div className="space-y-3">
        {!fixedType && (
          <Field label="Voucher type">
            <Select value={form.type} onChange={e => set({ type: e.target.value })}
              options={GA_SERIES_TYPES.map(t => ({ value: t, label: gaSeriesTypeLabel(t) }))} />
          </Field>
        )}
        {row?.source === 'carried' && <p className="text-xs text-amber-700">This type now runs on with {row.carried_from}&apos;s series. Setting one here gives {year.label} its own.</p>}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Prefix" hint={gst ? 'Letters, numerals, - and /' : 'Letters, numerals, - / . _'}>
            <Input autoFocus value={form.prefix} disabled={!mayEdit} className="font-mono" maxLength={20} placeholder={`${book.code}/${year.label.slice(2)}/`}
              onChange={e => set({ prefix: e.target.value })} />
            <FieldError>{problemOf('prefix')}</FieldError>
          </Field>
          <Field label="Suffix" hint="Optional">
            <Input value={form.suffix} disabled={!mayEdit} className="font-mono" maxLength={20} onChange={e => set({ suffix: e.target.value })} />
            <FieldError>{problemOf('suffix')}</FieldError>
          </Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Counter width" hint="Digits, zero-padded">
            <Input value={form.width} disabled={!mayEdit} inputMode="numeric" onChange={e => set({ width: e.target.value })} />
            <FieldError>{problemOf('width')}</FieldError>
          </Field>
          <Field label="First number">
            <Input value={form.start_no} disabled={!mayEdit} inputMode="numeric" onChange={e => set({ start_no: e.target.value })} />
            <FieldError>{problemOf('start_no')}</FieldError>
          </Field>
          <Field label="Restarts">
            <Select value={form.restart} disabled={!mayEdit} onChange={e => set({ restart: e.target.value || 'yearly' })}
              options={GA_SERIES_RESTARTS.map(r => ({ value: r.key, label: r.label }))} />
          </Field>
        </div>
        <p className="text-[11px] text-[#6E6E73]">{GA_SERIES_RESTARTS.find(r => r.key === form.restart)?.about}</p>
        <div className="rounded-2xl border border-[#1D1D1F]/[0.06] bg-white/60 px-4 py-3">
          <div className="text-[10px] font-bold uppercase tracking-wide text-[#86868B]">The first number</div>
          <div className="mt-0.5 flex flex-wrap items-baseline gap-2">
            <span className="font-mono text-lg font-bold text-[#1D1D1F]">{first ?? '—'}</span>
            {first && <span className={`text-xs ${gst && first.length > GA_GST_NUMBER_MAX ? 'font-semibold text-red-700' : 'text-[#6E6E73]'}`}>{first.length} characters{gst ? ` of ${GA_GST_NUMBER_MAX}` : ''}</span>}
          </div>
          {checked.warnings.map(w => <p key={w.kind} className={`mt-1 text-xs ${w.kind === 'room' ? 'text-[#6E6E73]' : 'text-amber-700'}`}>{w.message}</p>)}
        </div>
        <Field label="Notes" hint="Optional">
          <Textarea value={form.notes} disabled={!mayEdit} maxLength={500} onChange={e => set({ notes: e.target.value })} />
        </Field>
        <FieldError>{problems.form}</FieldError>
      </div>
      {removing && (
        <ReasonDialog title={`Remove the ${gaSeriesTypeLabel(form.type).toLowerCase()} series of ${year.label}?`} confirmLabel="Remove"
          intro="The numbers it has given stay as they are. The next voucher of this type in this year takes the series an earlier year runs on with, or the default. Say why: it is kept in the activity log."
          onSubmit={remove} onClose={() => setRemoving(false)} />
      )}
    </Modal>
  );
}
