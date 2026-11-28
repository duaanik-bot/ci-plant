// Compliance › TDS: the TDS payable register by section, month and deductee, with each deduction mapped to the challan that
// deposited it and the interest a late deposit carries; the challans; Form 140's quarterly data with its checks; the TDS customers
// deducted against a Form 26AS / AIS file brought in; and the TCS register (master rows B18, B19, B37). Prepared, never filed.
//
//   GET /general-accounting/tds/payable · GET/POST /general-accounting/tds/challans · POST /general-accounting/tds/challans/:id/links
//   POST /general-accounting/tds/challan-links/:id/unlink · GET /general-accounting/tds/form140 · GET /general-accounting/tds/receivable
//   POST /general-accounting/tds/26as/import · GET /general-accounting/tds/tcs
// Keys: Alt+C record a challan · Alt+S map a challan to the deductions it paid (S9's "statutory payment details").
import { useMemo, useState } from 'react';
import { AlertTriangle, CircleX, Upload } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, Checkbox, DataTable, ExportMenu, Field, Input, KpiCard, KpiRow, Select, SubTabs, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import useReport from '../useReport.js';
import useFormWrite from '../useFormWrite.js';
import { LoadNotice } from '../ReportParts.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaToPaiseTyped } from '../../../lib/general-accounting/money.js';
import { GA_26AS_LABELS, gaFyOfDay, gaPeriodOf, gaRead26as } from '../../../lib/general-accounting/compliance.js';
import {
  Drill, Money, Note, PeriodSelect, defaultPeriod, docsOf, readTableFile, sha256Of, useCanExport, useCompliance, usePeriodChoices,
  useShareDocuments,
} from './parts.jsx';
import Drawer from '../shell/Drawer.jsx';
import KeyBar from '../shell/KeyBar.jsx';

const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const fyChoices = date => { const s = gaFyOfDay(date).start; return [s, s - 1].map(y => { const l = `${y}-${String((y + 1) % 100).padStart(2, '0')}`; return { value: l, label: `FY ${l}` }; }); };

function Payable() {
  const { book, version } = useCompliance();
  const { date } = useGaPeriod();
  const choices = usePeriodChoices({ years: true });
  const [period, setPeriod] = useState(() => gaFyOfDay(date).label);
  const [asOn, setAsOn] = useState(today());
  const p = gaPeriodOf(period);
  const { data, failed, reload } = useReport(p ? `/general-accounting/tds/payable?${new URLSearchParams({ book: String(book.id), from: p.from, to: p.to, as_on: asOn })}` : null, version);
  useShareDocuments(() => docsOf(data?.rows), [data]);
  const t = data?.totals;
  const columns = [
    { key: 'number', label: 'Voucher', card: 'title', render: r => <Drill ids={[r.voucher_id]} title={r.number}>{r.number}</Drill> },
    { key: 'voucher_date', label: 'Deducted on', card: 'metric' },
    { key: 'party_name', label: 'Deductee', card: 'subtitle' },
    { key: 'party_pan', label: 'PAN', render: r => <span className="font-mono text-xs">{r.party_pan || 'No PAN'}</span> },
    { key: 'section_code', label: 'Section', render: r => r.section_code || r.rule_key || '—' },
    { key: 'taxable_value_paise', label: 'Paid or credited', align: 'right', render: r => <Money paise={r.taxable_value_paise} /> },
    { key: 'rate', label: 'Rate', align: 'right', render: r => (r.rate == null ? '—' : `${r.rate}%`) },
    { key: 'withheld_paise', label: 'TDS', align: 'right', render: r => <Money paise={r.withheld_paise} /> },
    { key: 'due_on', label: 'Deposit by', render: r => r.due_on || '—' },
    { key: 'challan', label: 'Challan', render: r => (r.challan ? <span className="text-xs">{r.challan.challan_no} · {r.challan.paid_on}</span> : <span className="text-xs font-semibold text-red-600">Not deposited</span>) },
    { key: 'interest_paise', label: 'Interest', align: 'right', render: r => (r.interest_paise ? <span className="font-semibold text-red-600"><Money paise={r.interest_paise} /> <span className="text-xs font-normal">({r.months} m)</span></span> : '—') },
  ];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <PeriodSelect value={period} onChange={setPeriod} choices={choices} />
        <Field label="Interest as on" className="w-44"><Input type="date" value={asOn} onChange={e => setAsOn(e.target.value || today())} /></Field>
      </div>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the TDS register" onRetry={reload} />
      {t && (
        <KpiRow cols={5}>
          <KpiCard compact label="Deducted" value={<Money paise={t.withheld_paise} />} />
          <KpiCard compact label="Deposited" value={<Money paise={t.deposited_paise} />} />
          <KpiCard compact label="Not deposited" value={<Money paise={t.undeposited_paise} />} tone={t.undeposited_paise ? 'danger' : undefined} />
          <KpiCard compact label="Interest" value={<Money paise={t.interest_paise} />} tone={t.interest_paise ? 'danger' : undefined} />
          <KpiCard compact label="Late deposits" value={t.late} />
        </KpiRow>
      )}
      {data?.by_section?.length > 0 && (
        <section className="space-y-2">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-500">By section and month</h4>
          <DataTable dense rows={data.by_section} getRowId={r => `${r.rule_key}${r.section_code}${r.month}`} columns={[
            { key: 'section', label: 'Section', card: 'title', render: r => r.section_code || r.rule_key || '—' }, { key: 'month', label: 'Month', render: r => gaPeriodOf(r.month)?.label },
            { key: 'count', label: 'Deductions', align: 'right', render: r => <Drill ids={r.voucher_ids} title={`${r.section_code || r.rule_key} · ${r.month}`}>{r.count}</Drill> },
            { key: 'base_paise', label: 'Paid or credited', align: 'right', render: r => <Drill ids={r.voucher_ids} title={`${r.section_code || r.rule_key} · ${r.month}`}><Money paise={r.base_paise} /></Drill> },
            { key: 'withheld_paise', label: 'TDS', align: 'right', render: r => <Drill ids={r.voucher_ids} title={`${r.section_code || r.rule_key} · ${r.month}`}><Money paise={r.withheld_paise} /></Drill> },
            { key: 'deposited_paise', label: 'Deposited', align: 'right', render: r => <Money paise={r.deposited_paise} /> },
            { key: 'interest_paise', label: 'Interest', align: 'right', render: r => <Money paise={r.interest_paise} /> },
          ]} />
        </section>
      )}
      {data && <DataTable columns={columns} rows={data.rows} getRowId={r => r.tax_id} empty="No TDS deducted in this period." exportName={book.can_export ? `TDS payable — ${book.name}` : undefined} />}
      {(data?.notes || []).map(n => <Note key={n} tone="quiet">{n}</Note>)}
    </div>
  );
}

function ChallanModal({ onClose, onDone }) {
  const { book } = useCompliance();
  const toast = useToast();
  const { problems, attempt } = useFormWrite();
  const [f, setF] = useState({ challan_no: '', bsr_code: '', paid_on: today(), amount: '', period_key: '', sections: '', notes: '' });
  const [amountProblem, setAmountProblem] = useState(null);
  const set = k => e => setF(prev => ({ ...prev, [k]: e.target.value }));
  const save = async () => {
    let amount;
    try { amount = gaToPaiseTyped(f.amount); setAmountProblem(null); } catch (e) { setAmountProblem(e.message); return; }
    const body = { book_id: book.id, challan_no: f.challan_no, bsr_code: f.bsr_code || null, paid_on: f.paid_on, amount_paise: amount, period_key: f.period_key,
      section_codes: f.sections.split(',').map(x => x.trim()).filter(Boolean), notes: f.notes || null };
    if (await attempt(() => api.post('/general-accounting/tds/challans', body))) { toast?.success('Challan recorded'); onDone(); onClose(); }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Accept', run: save, inInputs: true }], { scope: 'Record a challan' });
  return (
    <Modal open onClose={onClose} title="Record a TDS challan"
      footer={<><Button variant="secondary" onClick={onClose}>Quit (Esc)</Button><Button onClick={save}>Accept (Ctrl+A)</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Challan serial no." required hint={problems.challan_no}><Input autoFocus value={f.challan_no} onChange={set('challan_no')} /></Field>
        <Field label="BSR code" hint={problems.bsr_code || 'The bank branch\'s seven digits'}><Input inputMode="numeric" value={f.bsr_code} onChange={set('bsr_code')} /></Field>
        <Field label="Paid on" required hint={problems.paid_on}><Input type="date" value={f.paid_on} onChange={set('paid_on')} /></Field>
        <Field label="Amount (₹)" required hint={amountProblem || problems.amount_paise}><Input inputMode="decimal" value={f.amount} onChange={set('amount')} /></Field>
        <Field label="Month of deduction it pays" required hint={problems.period_key || 'Like 2027-01'}><Input value={f.period_key} onChange={set('period_key')} placeholder="YYYY-MM" /></Field>
        <Field label="Sections (comma separated)"><Input value={f.sections} onChange={set('sections')} placeholder="393(1) 6(i)" /></Field>
        <Field label="Notes" className="sm:col-span-2"><Textarea value={f.notes} onChange={set('notes')} /></Field>
      </div>
      {problems.form && <p className="mt-2 text-sm font-medium text-red-600">{problems.form}</p>}
    </Modal>
  );
}

function MapModal({ challan, deductions, onClose, onDone }) {
  const toast = useToast();
  const { problems, attempt } = useFormWrite();
  const open = deductions.filter(d => !d.challan);
  const [picked, setPicked] = useState(() => new Set(open.filter(d => d.month === challan.period_key).map(d => d.tax_id)));
  const total = open.filter(d => picked.has(d.tax_id)).reduce((s, d) => s + d.withheld_paise, 0);
  const save = async () => {
    if (!picked.size) { toast?.info('Pick the deductions this challan paid'); return; }
    if (await attempt(() => api.post(`/general-accounting/tds/challans/${challan.id}/links`, { voucher_tax_ids: [...picked] }))) { toast?.success('Mapped'); onDone(); onClose(); }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Accept', run: save, inInputs: true }], { scope: 'Map a challan' });
  return (
    <Modal open wide onClose={onClose} title={`Map challan ${challan.challan_no} (${challan.paid_on}) to the deductions it paid`}
      footer={<><span className="mr-auto self-center text-sm">Picked <Money paise={total} /> of <Money paise={challan.unlinked_paise} /> unmapped</span><Button variant="secondary" onClick={onClose}>Quit (Esc)</Button><Button onClick={save}>Accept (Ctrl+A)</Button></>}>
      {open.length === 0 ? <p className="text-sm text-slate-400">Every deduction of the year is mapped to a challan.</p> : (
        <DataTable dense rows={open} getRowId={r => r.tax_id} serialNumber={false} columns={[
          { key: 'pick', label: '', sortable: false, render: r => <Checkbox checked={picked.has(r.tax_id)} onChange={() => setPicked(prev => { const n = new Set(prev); if (n.has(r.tax_id)) n.delete(r.tax_id); else n.add(r.tax_id); return n; })} /> },
          { key: 'number', label: 'Voucher', card: 'title' }, { key: 'voucher_date', label: 'Deducted on' }, { key: 'party_name', label: 'Deductee' },
          { key: 'section_code', label: 'Section' }, { key: 'withheld_paise', label: 'TDS', align: 'right', render: r => <Money paise={r.withheld_paise} /> },
        ]} />
      )}
      {problems.form && <p className="mt-2 text-sm font-medium text-red-600">{problems.form}</p>}
    </Modal>
  );
}

function Challans() {
  const { book, can, version, bump } = useCompliance();
  const toast = useToast();
  const { date } = useGaPeriod();
  const [fy, setFy] = useState(() => gaFyOfDay(date).label);
  const [recording, setRecording] = useState(false);
  const [open, setOpen] = useState(null);
  const [mapping, setMapping] = useState(false);
  const [unlinking, setUnlinking] = useState(null);
  const [reason, setReason] = useState('');
  const p = gaPeriodOf(fy);
  const { data, failed, reload } = useReport(`/general-accounting/tds/challans?${new URLSearchParams({ book: String(book.id), fy })}`, version);
  const reg = useReport(p ? `/general-accounting/tds/payable?${new URLSearchParams({ book: String(book.id), from: p.from, to: p.to })}` : null, version);
  useShareDocuments(() => docsOf(reg.data?.rows), [reg.data]);
  const challan = (data?.challans ?? []).find(c => c.id === open) ?? null;
  const linked = (reg.data?.rows ?? []).filter(r => r.challan?.id === open);
  const keys = [
    { key: 'Alt+C', label: 'Record a challan', run: () => setRecording(true), when: () => can('compliance'), bar: true },
    { key: 'Alt+S', label: 'Map to deductions', run: () => (challan ? setMapping(true) : toast?.info('Open a challan first')), when: () => can('compliance'), bar: true },
  ];
  useGaHotkeys(keys, { scope: 'TDS challans' });
  const unlink = async () => {
    try { await api.post(`/general-accounting/tds/challan-links/${unlinking.challan.link_id}/unlink`, { reason }); toast?.success('Unlinked'); setUnlinking(null); setReason(''); bump(); } catch { /* said */ }
  };
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Financial year" className="w-44"><Select value={fy} onChange={e => setFy(e.target.value)} options={fyChoices(date)} /></Field>
        {can('compliance') && <Button size="sm" className="ml-auto" onClick={() => setRecording(true)}>Record a challan (Alt+C)</Button>}
      </div>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the challans" onRetry={reload} />
      <DataTable rows={data?.challans ?? []} getRowId={r => r.id} onRowClick={r => setOpen(r.id)} empty={data ? 'No challans recorded for this year.' : 'Loading…'}
        exportName={book.can_export ? `TDS challans — ${book.name}` : undefined} columns={[
          { key: 'challan_no', label: 'Challan', card: 'title', render: r => <span className="font-semibold">{r.challan_no}</span> }, { key: 'bsr_code', label: 'BSR' },
          { key: 'paid_on', label: 'Paid on', card: 'metric' }, { key: 'period_key', label: 'Pays', render: r => gaPeriodOf(r.period_key)?.label ?? r.period_key },
          { key: 'amount_paise', label: 'Amount', align: 'right', render: r => <Money paise={r.amount_paise} /> },
          { key: 'linked_paise', label: 'Mapped', align: 'right', render: r => <Money paise={r.linked_paise} /> },
          { key: 'unlinked_paise', label: 'Unmapped', align: 'right', render: r => (r.unlinked_paise ? <span className="text-amber-700"><Money paise={r.unlinked_paise} /></span> : '—') },
        ]} />
      <KeyBar bindings={keys} sticky={false} />
      {challan && (
        <Drawer open onClose={() => setOpen(null)} width="lg" title={`Challan ${challan.challan_no}`} subtitle={`${challan.bsr_code || 'BSR —'} · paid ${challan.paid_on} · ${challan.section_codes?.join(', ') || 'sections not given'}`}
          footer={can('compliance') ? <Button size="sm" onClick={() => setMapping(true)}>Map to deductions (Alt+S)</Button> : null}>
          <p className="mb-3 text-sm">Paid <Money paise={challan.amount_paise} />; mapped <Money paise={challan.linked_paise} />.</p>
          <DataTable dense rows={linked} getRowId={r => r.tax_id} serialNumber={false} empty="No deduction is mapped to this challan yet." columns={[
            { key: 'number', label: 'Voucher', card: 'title', render: r => <Drill ids={[r.voucher_id]} title={r.number}>{r.number}</Drill> },
            { key: 'party_name', label: 'Deductee' }, { key: 'withheld_paise', label: 'TDS', align: 'right', render: r => <Money paise={r.withheld_paise} /> },
            ...(can('compliance') ? [{ key: 'unlink', label: '', sortable: false, render: r => <Button size="sm" variant="ghost" onClick={() => setUnlinking(r)}>Unlink</Button> }] : []),
          ]} />
        </Drawer>
      )}
      {recording && <ChallanModal onClose={() => setRecording(false)} onDone={bump} />}
      {mapping && challan && <MapModal challan={challan} deductions={reg.data?.rows ?? []} onClose={() => setMapping(false)} onDone={bump} />}
      {unlinking && (
        <Modal open onClose={() => setUnlinking(null)} title={`Unlink ${unlinking.number}`}
          footer={<><Button variant="secondary" onClick={() => setUnlinking(null)}>Quit (Esc)</Button><Button variant="danger" onClick={unlink}>Unlink</Button></>}>
          <Field label="Why? (required)"><Textarea autoFocus value={reason} onChange={e => setReason(e.target.value)} /></Field>
        </Modal>
      )}
    </div>
  );
}

const LEVEL_ICON = { error: <CircleX size={14} className="text-red-600" />, warning: <AlertTriangle size={14} className="text-amber-600" />, info: <AlertTriangle size={14} className="text-sky-600" /> };
function Form140() {
  const { book, version } = useCompliance();
  const { date } = useGaPeriod();
  const [fy, setFy] = useState(() => gaFyOfDay(date).label);
  const [quarter, setQuarter] = useState(() => String(Number(defaultPeriod(date, 'quarter').slice(-1))));
  const { data, failed, reload } = useReport(`/general-accounting/tds/form140?${new URLSearchParams({ book: String(book.id), fy, quarter })}`, version);
  useShareDocuments(() => docsOf(data?.rows), [data]);
  const mayExport = useCanExport();
  const spec = () => data && ({
    name: `Form 140 ${data.period.label} — ${book.name}`, title: `Form 140 data · ${data.period.label}`, subtitle: `${book.name} · TAN ${data.deductor.tan || 'to confirm'}`,
    meta: [data.prepared_note],
    sections: [{ heading: 'Deductees', columns: [
      { key: 'party_pan', label: 'PAN' }, { key: 'party_name', label: 'Deductee' }, { key: 'section', label: 'Section' }, { key: 'voucher_date', label: 'Date of payment/credit' },
      { key: 'taxable_value_paise', label: 'Amount paid/credited', export: r => r.taxable_value_paise / 100 }, { key: 'rate', label: 'Rate' },
      { key: 'withheld_paise', label: 'TDS', export: r => r.withheld_paise / 100 }, { key: 'bsr', label: 'BSR', export: r => r.challan?.bsr_code || '' },
      { key: 'challan_no', label: 'Challan', export: r => r.challan?.challan_no || '' }, { key: 'paid_on', label: 'Deposited on', export: r => r.challan?.paid_on || '' },
      { key: 'checks', label: 'Checks', export: r => r.checks.map(c => c.message).join(' | ') }], rows: data.rows }],
  });
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Financial year" className="w-44"><Select value={fy} onChange={e => setFy(e.target.value)} options={fyChoices(date)} /></Field>
        <Field label="Quarter" className="w-32"><Select value={quarter} onChange={e => setQuarter(e.target.value)} options={['1', '2', '3', '4'].map(q => ({ value: q, label: `Q${q}` }))} /></Field>
        {mayExport && <div className="ml-auto"><ExportMenu build={spec} label="Excel / PDF" /></div>}
      </div>
      <LoadNotice failed={failed} shown={Boolean(data)} what="Form 140" onRetry={reload} />
      {data && (
        <>
          <KpiRow cols={4}>
            <KpiCard compact label="Deductee rows" value={data.summary.rows} />
            <KpiCard compact label="TDS" value={<Money paise={data.summary.withheld_paise} />} />
            <KpiCard compact label="Errors" value={data.summary.errors} tone={data.summary.errors ? 'danger' : undefined} />
            <KpiCard compact label="Warnings" value={data.summary.warnings} />
          </KpiRow>
          {data.deductor.checks.map(c => <Note key={c.code} tone="warn">{c.message}</Note>)}
          <DataTable rows={data.rows} getRowId={r => r.tax_id} empty="No deductions in this quarter." columns={[
            { key: 'checks', label: '', sortable: false, render: r => <span className="flex gap-0.5">{r.checks.map(c => <span key={c.code} title={c.message}>{LEVEL_ICON[c.level]}</span>)}</span> },
            { key: 'number', label: 'Voucher', card: 'title', render: r => <Drill ids={[r.voucher_id]} title={r.number}>{r.number}</Drill> },
            { key: 'party_name', label: 'Deductee', card: 'subtitle' }, { key: 'party_pan', label: 'PAN', render: r => <span className="font-mono text-xs">{r.party_pan || 'No PAN'}</span> },
            { key: 'section', label: 'Section' }, { key: 'voucher_date', label: 'Paid/credited' },
            { key: 'taxable_value_paise', label: 'Amount', align: 'right', render: r => <Money paise={r.taxable_value_paise} /> },
            { key: 'withheld_paise', label: 'TDS', align: 'right', render: r => <Money paise={r.withheld_paise} /> },
            { key: 'challan', label: 'Challan', render: r => (r.challan ? `${r.challan.challan_no} · ${r.challan.paid_on}` : '—') },
            { key: 'problems', label: 'Checks', card: 'detail', render: r => <span className="text-xs">{r.checks.map(c => c.message).join(' ')}</span> },
          ]} />
          <Note tone="quiet">{data.prepared_note}</Note>
        </>
      )}
    </div>
  );
}

function Receivable() {
  const { book, can, version, bump } = useCompliance();
  const toast = useToast();
  const { date } = useGaPeriod();
  const [fy, setFy] = useState(() => gaFyOfDay(date).label);
  const [busy, setBusy] = useState(false);
  const { data, failed, reload } = useReport(`/general-accounting/tds/receivable?${new URLSearchParams({ book: String(book.id), fy })}`, version);
  useShareDocuments(() => docsOf((data?.match?.rows ?? []).map(r => r.books).filter(Boolean)), [data]);
  const bring = async e => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    try {
      const { format, data: raw } = await readTableFile(file);
      const read = gaRead26as(Array.isArray(raw) ? raw : []);
      if (!read.credits.length) { toast?.error(read.problems[0] || 'Nothing could be read from the file.'); return; }
      await api.post('/general-accounting/tds/26as/import', { book_id: book.id, fy_label: fy, kind: /ais/i.test(file.name) ? 'ais' : '26as', file_name: file.name,
        file_sha256: await sha256Of(file), source_format: format, credits: read.credits });
      toast?.success(`${read.credits.length} credits brought in`);
      bump();
    } catch (err) { if (!err?.status) toast?.error(`The file could not be read: ${err?.message || err}`); } finally { setBusy(false); }
  };
  const sm = data?.match?.summary;
  const rows = useMemo(() => (data?.match?.rows ?? []).map((r, i) => ({ ...r, _id: i })), [data]);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Financial year" className="w-44"><Select value={fy} onChange={e => setFy(e.target.value)} options={fyChoices(date)} /></Field>
        {can('compliance') && (
          <label className={`ml-auto inline-flex cursor-pointer items-center gap-2 rounded-full border border-white/75 bg-white/70 px-4 py-2 text-sm font-semibold shadow-sm hover:text-[#007AFF] ${busy ? 'opacity-50' : ''}`}>
            <Upload size={15} /> Bring in Form 26AS / AIS
            <input type="file" accept=".xlsx,.csv,.txt" className="hidden" disabled={busy} onChange={bring} />
          </label>
        )}
      </div>
      <Note tone="quiet">Download Form 26AS or the AIS from TRACES or the e-filing portal and bring it in (a sheet with named columns). {data?.format_note}</Note>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the TDS receivable" onRetry={reload} />
      {sm && (
        <KpiRow cols={4}>
          <KpiCard compact label="Matched" value={sm.matched + sm.probable} sub={sm.probable ? `${sm.probable} probable` : undefined} />
          <KpiCard compact label="Not in 26AS" value={sm.not_in_26as} sub={<Money paise={sm.at_risk_paise} />} tone={sm.not_in_26as ? 'danger' : undefined} />
          <KpiCard compact label="In 26AS, not in the books" value={sm.not_in_books} sub={<Money paise={sm.unclaimed_paise} />} />
          <KpiCard compact label="File" value={data.import ? data.import.line_count : '—'} sub={data.import ? data.import.file_name : 'none yet'} />
        </KpiRow>
      )}
      <DataTable rows={rows} getRowId={r => r._id} empty={data ? 'No TDS receivable in the books and no file for this year.' : 'Loading…'} columns={[
        { key: 'status', label: 'Match', card: 'title', render: r => GA_26AS_LABELS[r.status] },
        { key: 'books', label: 'In the books', render: r => (r.books ? <span><Drill ids={[r.books.voucher_id]} title={r.books.number}>{r.books.number}</Drill> · {r.books.party_name} · {r.books.voucher_date}</span> : '—') },
        { key: 'books_tds', label: 'TDS (books)', align: 'right', render: r => (r.books ? <Money paise={r.books.withheld_paise} /> : '—') },
        { key: 'credit', label: 'In 26AS', render: r => (r.credit ? `${r.credit.deductor_name || ''} · ${r.credit.deductor_tan || ''} · ${r.credit.txn_date || ''}` : '—') },
        { key: 'credit_tds', label: 'TDS (26AS)', align: 'right', render: r => (r.credit ? <Money paise={r.credit.tds_deducted_paise} /> : '—') },
      ]} />
    </div>
  );
}

function Tcs() {
  const { book, version } = useCompliance();
  const { date } = useGaPeriod();
  const choices = usePeriodChoices({ years: true });
  const [period, setPeriod] = useState(() => gaFyOfDay(date).label);
  const p = gaPeriodOf(period);
  const { data, failed, reload } = useReport(p ? `/general-accounting/tds/tcs?${new URLSearchParams({ book: String(book.id), from: p.from, to: p.to })}` : null, version);
  useShareDocuments(() => docsOf(data?.rows), [data]);
  return (
    <div className="space-y-4">
      <PeriodSelect value={period} onChange={setPeriod} choices={choices} />
      {data && <Note tone={data.rule_active ? 'info' : 'warn'}>{data.note}</Note>}
      <LoadNotice failed={failed} shown={Boolean(data)} what="the TCS register" onRetry={reload} />
      <DataTable rows={data?.rows ?? []} getRowId={r => r.tax_id} empty={data ? 'No TCS collected in this period.' : 'Loading…'} columns={[
        { key: 'number', label: 'Voucher', card: 'title', render: r => <Drill ids={[r.voucher_id]} title={r.number}>{r.number}</Drill> },
        { key: 'voucher_date', label: 'Date' }, { key: 'party_name', label: 'Buyer', card: 'subtitle' }, { key: 'party_pan', label: 'PAN' },
        { key: 'taxable_value_paise', label: 'Amount', align: 'right', render: r => <Money paise={r.taxable_value_paise} /> },
        { key: 'withheld_paise', label: 'TCS', align: 'right', render: r => <Money paise={r.withheld_paise} /> },
      ]} />
    </div>
  );
}

export default function TdsTab() {
  const [view, setView] = useState('payable');
  return (
    <div className="space-y-4">
      <div className="no-print"><SubTabs views={[{ key: 'payable', label: 'Payable register' }, { key: 'challans', label: 'Challans' }, { key: 'form140', label: 'Form 140' },
        { key: 'receivable', label: 'Receivable & 26AS' }, { key: 'tcs', label: 'TCS' }]} active={view} onChange={setView} /></div>
      {view === 'payable' && <Payable />}
      {view === 'challans' && <Challans />}
      {view === 'form140' && <Form140 />}
      {view === 'receivable' && <Receivable />}
      {view === 'tcs' && <Tcs />}
    </div>
  );
}
