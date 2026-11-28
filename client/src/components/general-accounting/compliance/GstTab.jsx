// Compliance › GST returns: the DATA of each return, prepared from the books (design §8.3; master rows B15–B17, B20, B21, B33, B34,
// B36, C4). GSTR-1 (and its JSON in the offline tool's shape: format to confirm), GSTR-1A amendments, GSTR-3B against the books, GSTR-2B
// brought in and matched with IMS recorded here, e-invoice and e-way bill files, GSTR-9. Prepared here and filed on the portal by hand,
// as before — and, with the GST portal link on (design 2026-11-21, plan Task 3), sent, filed and pulled through it from the link bars
// of GstLinkBar.jsx: GSTR-1 and GSTR-3B (Send to portal, Check status, File with OTP; 3B's Check liability), GSTR-2B (Pull from portal;
// its test pulls listed apart, never in the match) and IMS (Pull, Send actions). With the link off those bars offer nothing.
//
// Plain, Tally-like tables: Particulars, count, taxable value, IGST, CGST, SGST, cess; every count and amount opens the vouchers
// behind it. Keys (S9's table, scope "GST returns"): F6 check party GSTINs · F7 check HSN/SAC · F10 or Alt+A record the period's
// return as filed · X the offline file · Ctrl+E the Excel; GSTR-3B F8 the ITC breakup; GSTR-2B Alt+S (and IMS F10) the IMS action.
import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ShieldAlert, ShieldCheck, Upload } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, DataTable, ExportMenu, Field, KpiCard, KpiRow, Select, SubTabs, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import useReport from '../useReport.js';
import useFormWrite from '../useFormWrite.js';
import { LoadNotice } from '../ReportParts.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import {
  GA_IMS, GA_MATCH_LABELS, gaAddHeads, gaLooksGstin, gaPeriodOf, gaRead2b, gaZeroHeads,
} from '../../../lib/general-accounting/compliance.js';
import { RecordFiledModal } from './CalendarTab.jsx';
import { Gstr2bLinkBar, Gstr2bTestPulls, ReturnLinkBar } from './GstLinkBar.jsx';
import {
  Drill, HEAD_COLS, ItemStatus, Money, Note, PeriodSelect, PreparedNote, ProblemList, SectionTable, defaultPeriod, docsOf,
  downloadJson, headColumns, readTableFile, sha256Of, useCanExport, useCompliance, usePeriodChoices, useShareDocuments,
} from './parts.jsx';
import Drawer from '../shell/Drawer.jsx';
import KeyBar from '../shell/KeyBar.jsx';

const sum = list => list.reduce((acc, r) => gaAddHeads(acc, r), gaZeroHeads());
const row = (key, label, list, extra = {}) => ({ key, label, count: list.length, ids: [...new Set(list.flatMap(r => (r.voucher_id != null ? [r.voucher_id] : r.voucher_ids || [])))], ...sum(list), ...extra });
const rupees = paise => (paise ?? 0) / 100;
const headExport = HEAD_COLS.map(([key, label]) => ({ key, label, export: r => rupees(r[key]) }));

// Share the page's drill list with this return's documents.
function useDocuments(data) {
  const { setDocuments } = useCompliance();
  useEffect(() => { if (data?.documents) setDocuments?.(data.documents); }, [data, setDocuments]);
}

async function excel(spec) {
  const { exportXLSX } = await import('../../../lib/exporter');
  await exportXLSX(spec);
}

// The period's return item: its status, and Record as filed.
function ReturnItem({ item, onRecord }) {
  const { can } = useCompliance();
  if (!item) return <Note tone="quiet">This period's return is not on the calendar yet (Compliance › Calendar, Alt+U).</Note>;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-[#1D1D1F]/[0.07] bg-white/70 px-4 py-2.5 text-sm">
      <span className="font-medium">{item.title}</span><span className="tabular-nums text-slate-500">due {item.due_on}</span>
      <ItemStatus item={item} />
      {item.status === 'filed_outside' && <span className="text-xs text-slate-500">{item.filed_reference} · {item.filed_on} · Recorded by {item.filed_recorded_by} — not confirmed by an integration</span>}
      {can('compliance') && item.status !== 'not_applicable' && <Button size="sm" variant="secondary" className="ml-auto" onClick={() => onRecord(item)}>Record as filed (F10)</Button>}
    </div>
  );
}

// ── GSTR-1 ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

function Gstr1View({ period, setPeriod }) {
  const { book, can, version, bump } = useCompliance();
  const toast = useToast();
  const choices = usePeriodChoices();
  const [recording, setRecording] = useState(null);
  const [check, setCheck] = useState(null);
  const { data, failed, reload } = useReport(`/general-accounting/gst/gstr1?${new URLSearchParams({ book: String(book.id), period })}`, version);
  const hsnMaster = useReport(`/general-accounting/hsn-codes?book=${book.id}`, version);
  useDocuments(data);
  const mayExport = useCanExport();
  const s = data?.sections;
  const summary = useMemo(() => (s ? [
    row('b2b', '4A · B2B invoices (registered buyers)', s.b2b),
    row('b2cl', '5 · B2C (large) invoices — inter-State above the limit', s.b2cl),
    row('b2cs', '7 · B2C (small) — consolidated by place and rate', s.b2cs, { count: s.b2cs.length }),
    row('cdnr', '9B · Credit and debit notes (registered)', s.cdnr),
    row('cdnur', '9B · Credit and debit notes (unregistered, B2CL)', s.cdnur),
    row('exp', '6A · Exports', s.exp),
    { key: 'nil', label: '8 · Nil-rated, exempt and non-GST', count: s.nil.length, ids: [...new Set(s.nil.flatMap(n => n.voucher_ids))], taxable_value_paise: s.nil.reduce((t, n) => t + n.nil_paise + n.exempt_paise + n.non_gst_paise, 0), igst_paise: null, cgst_paise: null, sgst_paise: null, cess_paise: null },
    row('at', '11A · Tax on advances received (no invoice yet)', s.at, { count: s.at.length }),
    row('txpd', '11B · Advances adjusted against this period\'s invoices (−)', s.txpd, { count: s.txpd.length }),
    { key: 'total', label: 'Total liability (net of notes and advances adjusted)', total: true, count: null, ids: [...new Set([...s.b2b, ...s.b2cl, ...s.cdnr, ...s.cdnur, ...s.exp].map(d => d.voucher_id).concat([...s.b2cs, ...s.at, ...s.txpd].flatMap(x => x.voucher_ids)))], ...s.totals },
  ] : []), [s]);
  const record = () => { if (data?.item && can('compliance')) setRecording(data.item); else toast?.info('This period\'s GSTR-1 is not on the calendar yet.'); };
  const offline = async () => {
    if (!mayExport) { toast?.info('This login may not export from these books.'); return; }
    try { const r = await api.post('/general-accounting/gst/gstr1/export', { book_id: book.id, period }); downloadJson(r.file_name, r.json); toast?.success('GSTR-1 JSON downloaded — format to confirm before upload'); } catch { /* said */ }
  };
  const advanceExport = [{ key: 'supply', label: 'Supply' }, { key: 'place_of_supply', label: 'Place of supply' }, { key: 'rate', label: 'Rate' },
    { key: 'taxable_value_paise', label: 'Advance less its tax', export: r => rupees(r.taxable_value_paise) }, ...headExport.slice(1)];
  const spec = () => {
    if (!s) return null;
    const docCols = [{ key: 'number', label: 'Number' }, { key: 'date', label: 'Date' }, { key: 'party_name', label: 'Party' }, { key: 'gstin', label: 'GSTIN' },
      { key: 'place_of_supply', label: 'Place of supply' }, { key: 'value_paise', label: 'Value', export: r => rupees(r.value_paise) }, ...headExport];
    return {
      name: `GSTR-1 ${data.period.label} — ${book.name}`, title: `GSTR-1 data · ${data.period.label}`, subtitle: `${book.name} · GSTIN ${data.gstin || 'to confirm'}`,
      meta: ['Prepared by General Accounting — upload and filing are done on the government portal.'], sheetPerSection: true,
      sections: [
        { heading: 'Summary', columns: [{ key: 'label', label: 'Particulars' }, { key: 'count', label: 'Count' }, ...headExport], rows: summary },
        { heading: 'B2B', columns: [...docCols.slice(0, 5), { key: 'reverse_charge', label: 'Reverse charge', export: r => (r.reverse_charge ? 'Y' : 'N') }, { key: 'invoice_type', label: 'Type' }, docCols[5], ...headExport], rows: s.b2b },
        { heading: 'B2CL', columns: docCols, rows: s.b2cl },
        { heading: 'B2CS', columns: [{ key: 'supply', label: 'Supply' }, { key: 'place_of_supply', label: 'Place of supply' }, { key: 'rate', label: 'Rate' }, { key: 'type', label: 'Type' }, ...headExport], rows: s.b2cs },
        { heading: 'CDNR', columns: [{ key: 'note_type', label: 'Note' }, ...docCols], rows: s.cdnr },
        { heading: 'CDNUR', columns: [{ key: 'note_type', label: 'Note' }, ...docCols], rows: s.cdnur },
        { heading: 'EXP', columns: [{ key: 'with_tax', label: 'With tax', export: r => (r.with_tax ? 'Y' : 'N') }, ...docCols], rows: s.exp },
        { heading: 'Nil-Exempt-NonGST', columns: [{ key: 'supply', label: 'Supply' }, { key: 'recipient', label: 'Recipient' }, { key: 'nil_paise', label: 'Nil', export: r => rupees(r.nil_paise) }, { key: 'exempt_paise', label: 'Exempt', export: r => rupees(r.exempt_paise) }, { key: 'non_gst_paise', label: 'Non-GST', export: r => rupees(r.non_gst_paise) }], rows: s.nil },
        { heading: 'Advances 11A', columns: advanceExport, rows: s.at },
        { heading: 'Advances adjusted 11B', columns: advanceExport, rows: s.txpd },
        { heading: 'HSN B2B', columns: [{ key: 'hsn_sac', label: 'HSN/SAC' }, { key: 'description', label: 'Description' }, { key: 'uqc', label: 'UQC' }, { key: 'qty', label: 'Quantity (fill in)' }, { key: 'rate', label: 'Rate' }, ...headExport], rows: s.hsn_b2b },
        { heading: 'HSN B2C', columns: [{ key: 'hsn_sac', label: 'HSN/SAC' }, { key: 'description', label: 'Description' }, { key: 'uqc', label: 'UQC' }, { key: 'qty', label: 'Quantity (fill in)' }, { key: 'rate', label: 'Rate' }, ...headExport], rows: s.hsn_b2c },
        { heading: 'Documents issued', columns: [{ key: 'doc_type', label: 'Document' }, { key: 'from', label: 'From' }, { key: 'to', label: 'To' }, { key: 'total', label: 'Total' }, { key: 'cancelled', label: 'Cancelled' }, { key: 'net_issued', label: 'Net issued' }], rows: s.docs },
      ].filter(x => x.rows.length),
    };
  };
  const checkGstins = () => {
    if (!s) return;
    const docs = [...s.b2b, ...s.cdnr];
    const bad = docs.filter(d => d.gstin && !gaLooksGstin(d.gstin));
    const problems = (s.problems || []).filter(p => p.code === 'bad_gstin');
    setCheck({ title: 'Party GSTINs (F6)', lines: [...new Set([...bad.map(d => `${d.number}: ${d.gstin} is not a GSTIN`), ...problems.map(p => p.message)])],
      ok: `Every registered party's GSTIN in ${data.period.label} has a GSTIN's shape and check character.` });
  };
  const checkHsn = () => {
    if (!s) return;
    const known = new Set((hsnMaster.data?.codes ?? []).map(c => c.code));
    const lines = [...(s.problems || []).filter(p => p.code === 'no_hsn').map(p => p.message),
      ...[...new Set([...s.hsn_b2b, ...s.hsn_b2c].map(h => h.hsn_sac).filter(Boolean))].filter(c => !known.has(c)).map(c => `${c} is not in the HSN/SAC master (Tax codes › HSN/SAC).`)];
    setCheck({ title: 'HSN/SAC codes (F7)', lines, ok: `Every line in ${data.period.label} carries an HSN/SAC in the master.` });
  };
  const keys = [
    { key: 'F6', label: 'Check GSTINs', run: checkGstins, bar: true },
    { key: 'F7', label: 'Check HSN/SAC', run: checkHsn, bar: true },
    { key: 'F10', label: 'Record as filed', run: record, when: () => can('compliance'), bar: true },
    { key: 'Alt+A', label: 'Update the ARN', run: record, when: () => can('compliance') },
    { key: 'X', label: 'Offline file (JSON)', run: offline, when: () => mayExport, bar: true },
    { key: 'Ctrl+E', label: 'Excel', run: () => { const sp = spec(); if (sp) excel(sp); }, when: () => mayExport, bar: true },
  ];
  useGaHotkeys(keys, { scope: 'GST returns' });

  const docColumns = title => [
    { key: 'number', label: 'Invoice', card: 'title', render: r => <Drill ids={[r.voucher_id]} title={`${title} · ${r.number}`}>{r.number}</Drill> },
    { key: 'date', label: 'Date', card: 'metric' },
    { key: 'party_name', label: 'Party', card: 'subtitle' },
    { key: 'gstin', label: 'GSTIN', render: r => <span className="font-mono text-xs">{r.gstin || 'Unregistered'}</span> },
    { key: 'place_of_supply', label: 'POS' },
    { key: 'value_paise', label: 'Value', align: 'right', render: r => <Money paise={r.value_paise} /> },
    ...headColumns(r => `${title} · ${r.number}`, { ids: r => [r.voucher_id] }),
  ];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <PeriodSelect value={period} onChange={setPeriod} choices={choices} />
        <div className="ml-auto flex gap-2">
          {mayExport && <Button size="sm" variant="secondary" onClick={offline}>Offline file · JSON (X)</Button>}
          {mayExport && <ExportMenu build={spec} label="Excel / PDF (Ctrl+E)" />}
        </div>
      </div>
      <LoadNotice failed={failed} shown={Boolean(data)} what="GSTR-1" onRetry={reload} />
      {data && <ReturnItem item={data.item} onRecord={setRecording} />}
      <ReturnLinkBar form="GSTR1" period={period} ready={Boolean(data)} />
      {data && !data.rule && <Note tone="warn">The GSTR-1 rule (IN.GST.RETURN.GSTR1) is not active, so the B2CL limit is not known: review it in Rules.</Note>}
      {s && <SectionTable rows={summary} />}
      {s && <ProblemList problems={s.problems} />}
      {s && s.b2b.length > 0 && <Section title="B2B invoices"><DataTable columns={docColumns('B2B')} rows={s.b2b} getRowId={r => r.voucher_id} dense /></Section>}
      {s && s.b2cl.length > 0 && <Section title="B2C (large)"><DataTable columns={docColumns('B2CL')} rows={s.b2cl} getRowId={r => r.voucher_id} dense /></Section>}
      {s && s.b2cs.length > 0 && (
        <Section title="B2C (small)">
          <DataTable dense getRowId={r => `${r.supply}${r.place_of_supply}${r.rate}`} rows={s.b2cs} columns={[
            { key: 'supply', label: 'Supply', card: 'title', render: r => (r.supply === 'INTER' ? 'Inter-State' : 'Intra-State') }, { key: 'place_of_supply', label: 'Place of supply' },
            { key: 'rate', label: 'Rate', align: 'right', render: r => `${r.rate}%` }, ...headColumns(r => `B2CS ${r.place_of_supply} at ${r.rate}%`)]} />
        </Section>
      )}
      {s && (s.at.length + s.txpd.length) > 0 && (
        <Section title="Advances (Table 11) — tax on advances received, and advances adjusted against invoices">
          <DataTable dense getRowId={r => `${r.side}${r.supply}${r.place_of_supply}${r.rate}`}
            rows={[...s.at.map(a => ({ ...a, side: '11A' })), ...s.txpd.map(a => ({ ...a, side: '11B' }))]} columns={[
              { key: 'side', label: 'Table', card: 'title', render: r => (r.side === '11A' ? '11A Received' : '11B Adjusted (−)') },
              { key: 'supply', label: 'Supply', render: r => (r.supply === 'INTER' ? 'Inter-State' : 'Intra-State') }, { key: 'place_of_supply', label: 'Place of supply' },
              { key: 'rate', label: 'Rate', align: 'right', render: r => `${r.rate}%` }, ...headColumns(r => `${r.side} ${r.place_of_supply} at ${r.rate}%`)]} />
          <Note tone="quiet">The taxable value of an advance is the advance less its tax. Whether the portal's "Gross Advance Received" takes that figure
            or the advance with its tax is to confirm with the CA. Table 11A is for advances not invoiced in the same period (GST portal help): an
            advance and its adjustment in one period cancel here, and are left out of both tables — confirm with the CA. An advance adjusted (11B) is
            a tax row whose section code is advance_adjustment.</Note>
        </Section>
      )}
      {s && s.cdnr.length > 0 && <Section title="Credit and debit notes (registered)"><DataTable columns={[{ key: 'note_type', label: 'Note', render: r => (r.note_type === 'C' ? 'Credit' : 'Debit') }, ...docColumns('CDNR')]} rows={s.cdnr} getRowId={r => r.voucher_id} dense /></Section>}
      {s && (s.hsn_b2b.length + s.hsn_b2c.length) > 0 && (
        <Section title="HSN summary (Table 12) — fill the quantities from the invoices before upload">
          <DataTable dense rows={[...s.hsn_b2b.map(h => ({ ...h, tab: 'B2B' })), ...s.hsn_b2c.map(h => ({ ...h, tab: 'B2C' }))]} getRowId={r => `${r.tab}${r.hsn_sac}${r.rate}`}
            columns={[{ key: 'tab', label: 'Tab' }, { key: 'hsn_sac', label: 'HSN/SAC', card: 'title' }, { key: 'uqc', label: 'UQC' }, { key: 'rate', label: 'Rate', align: 'right', render: r => `${r.rate}%` },
              ...headColumns(r => `HSN ${r.hsn_sac} at ${r.rate}%`)]} />
        </Section>
      )}
      {s && s.docs.length > 0 && (
        <Section title="Documents issued (Table 13)">
          <DataTable dense rows={s.docs} getRowId={r => `${r.doc_type}${r.series}`} columns={[{ key: 'doc_type', label: 'Document', card: 'title' }, { key: 'from', label: 'From' }, { key: 'to', label: 'To' },
            { key: 'total', label: 'Total', align: 'right' }, { key: 'cancelled', label: 'Cancelled', align: 'right' }, { key: 'net_issued', label: 'Net issued', align: 'right' }]} />
        </Section>
      )}
      {data && <Note tone="quiet">{data.format_note}</Note>}
      <PreparedNote />
      <KeyBar bindings={keys} sticky={false} />
      {recording && <RecordFiledModal item={recording} onClose={() => setRecording(null)} onDone={bump} />}
      {check && (
        <Drawer open onClose={() => setCheck(null)} title={check.title} subtitle={data?.period?.label}>
          {check.lines.length ? <ul className="list-disc space-y-1 pl-5 text-sm">{check.lines.map(l => <li key={l}>{l}</li>)}</ul>
            : <Note>{check.ok}</Note>}
        </Drawer>
      )}
    </div>
  );
}

const Section = ({ title, children }) => (
  <section className="space-y-2">
    <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-500">{title}</h4>
    {children}
  </section>
);

// ── GSTR-1A ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

function Gstr1aView() {
  const { book, version } = useCompliance();
  const { data, failed, reload } = useReport(`/general-accounting/gst/gstr1a?book=${book.id}`, version);
  useShareDocuments(() => docsOf(data?.amendments), [data]);
  const labels = { cancelled_after_filing: 'Reversed after the filing was recorded', added_after_filing: 'Posted after the filing was recorded', re_entered_after_filing: 'Re-entered after the filing was recorded' };
  const columns = [
    { key: 'period_label', label: 'Period', card: 'metric' },
    { key: 'number', label: 'Voucher', card: 'title', render: r => <Drill ids={[r.voucher_id]} title={r.number}>{r.number}</Drill> },
    { key: 'doc_no', label: 'Number as issued', render: r => <span className="font-mono text-xs">{r.doc_no || r.number}</span> },
    { key: 'voucher_date', label: 'Date' },
    { key: 'change', label: 'What changed', card: 'subtitle', render: r => labels[r.change] },
    { key: 'total_paise', label: 'Value', align: 'right', render: r => <Money paise={r.total_paise} /> },
    { key: 'where', label: 'Where it goes', card: 'detail' },
    { key: 'filed_reference', label: 'GSTR-1 recorded', card: 'detail',
      render: r => `${r.filed_reference} · ${r.filed_on} · ${r.filed_by === 'gsp' ? 'filed through the GST link' : 'recorded as filed by hand'}` },
  ];
  return (
    <div className="space-y-4">
      <Note tone="quiet">A GSTR-1 recorded as filed is compared with the books: what was reversed, posted or re-entered for its period after the
        filing was recorded goes in GSTR-1A while that period's GSTR-3B is not filed, and in a later GSTR-1's amendments once it is (CGST Rules r.59).</Note>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the GSTR-1A list" onRetry={reload} />
      <DataTable columns={columns} rows={data?.amendments ?? []} getRowId={r => `${r.period_key}-${r.voucher_id}`}
        empty={data ? (data.periods.length ? 'Nothing changed after the recorded filings.' : 'No GSTR-1 is recorded as filed yet.') : 'Loading…'}
        exportName={book.can_export ? `GSTR-1A amendments — ${book.name}` : undefined} />
    </div>
  );
}

// ── GSTR-3B ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const ROLE_NAMES = { output_igst: 'Output IGST', output_cgst: 'Output CGST', output_sgst: 'Output SGST', output_cess: 'Output cess', input_igst: 'Input IGST', input_cgst: 'Input CGST',
  input_sgst: 'Input SGST', input_cess: 'Input cess', rcm_payable: 'Reverse charge payable' };

function Gstr3bView({ period, setPeriod }) {
  const { book, can, version, bump } = useCompliance();
  const choices = usePeriodChoices();
  const [recording, setRecording] = useState(null);
  const [breakup, setBreakup] = useState(false);
  const { data, failed, reload } = useReport(`/general-accounting/gst/gstr3b?${new URLSearchParams({ book: String(book.id), period })}`, version);
  useDocuments(data);
  const t = data;
  const r31 = t ? [
    { key: 'a', label: '(a) Outward taxable supplies (other than zero-rated, nil-rated and exempted)', ...t.t31.a, ids: t.t31.a.voucher_ids },
    ...(t.advances?.received?.voucher_ids?.length ? [{ key: 'a_adv', label: 'of (a): tax on advances received (GSTR-1 11A)', ...t.advances.received, ids: t.advances.received.voucher_ids, indent: true }] : []),
    ...(t.advances?.adjusted?.voucher_ids?.length ? [{ key: 'a_adj', label: 'taken off (a): advances adjusted (GSTR-1 11B)', ...t.advances.adjusted, ids: t.advances.adjusted.voucher_ids, indent: true }] : []),
    { key: 'b', label: '(b) Outward taxable supplies (zero-rated)', ...t.t31.b, ids: t.t31.b.voucher_ids },
    { key: 'c', label: '(c) Other outward supplies (nil-rated, exempted)', ...t.t31.c, ids: t.t31.c.voucher_ids },
    { key: 'd', label: '(d) Inward supplies (liable to reverse charge)', ...t.t31.d, ids: t.t31.d.voucher_ids },
    { key: 'e', label: '(e) Non-GST outward supplies', ...t.t31.e, ids: t.t31.e.voucher_ids },
  ] : [];
  const r4 = t ? [
    { key: 'a1', label: 'A(1) Import of goods', ...t.t4.a1_import_goods, ids: t.t4.a1_import_goods.voucher_ids, indent: true },
    { key: 'a2', label: 'A(2) Import of services', ...t.t4.a2_import_services, ids: t.t4.a2_import_services.voucher_ids, indent: true },
    { key: 'a3', label: 'A(3) Inward supplies liable to reverse charge', ...t.t4.a3_reverse_charge, ids: t.t4.a3_reverse_charge.voucher_ids, indent: true },
    { key: 'a4', label: 'A(4) Inward supplies from ISD', ...t.t4.a4_isd, ids: t.t4.a4_isd.voucher_ids, indent: true },
    { key: 'a5', label: 'A(5) All other ITC', ...t.t4.a5_all_other, ids: t.t4.a5_all_other.voucher_ids, indent: true },
    { key: 'b1', label: 'B(1) Reversed: rules 38, 42, 43 and s.17(5) (blocked, as the books mark it)', ...t.t4.b1_rules_and_17_5, ids: t.t4.b1_rules_and_17_5.voucher_ids, indent: true },
    { key: 'b2', label: 'B(2) Reversed: others (rule 37, 180 days unpaid)', ...t.t4.b2_others, ids: t.t4.b2_others.voucher_ids, indent: true },
    { key: 'c', label: 'C Net ITC available (A − B)', ...t.t4.c_net, ids: t.t4.c_net.voucher_ids, total: true },
    { key: 'd2', label: 'D(2) Ineligible ITC', ...t.t4.d2_ineligible, ids: t.t4.d2_ineligible.voucher_ids },
  ] : [];
  const record = () => data?.item && can('compliance') && setRecording(data.item);
  const spec = () => t && ({
    name: `GSTR-3B ${t.period.label} — ${book.name}`, title: `GSTR-3B working · ${t.period.label}`, subtitle: book.name,
    meta: ['Prepared by General Accounting — filing is done on the government portal.'], sheetPerSection: true,
    sections: [
      { heading: '3.1', columns: [{ key: 'label', label: 'Particulars' }, ...headExport], rows: r31 },
      { heading: '3.2', columns: [{ key: 'place_of_supply', label: 'Place of supply' }, { key: 'taxable_value_paise', label: 'Taxable value', export: r => rupees(r.taxable_value_paise) }, { key: 'igst_paise', label: 'IGST', export: r => rupees(r.igst_paise) }], rows: t.t32 },
      { heading: '4', columns: [{ key: 'label', label: 'Particulars' }, ...headExport.slice(1)], rows: r4 },
      { heading: '3B vs books', columns: [{ key: 'role', label: 'Ledger', export: r => ROLE_NAMES[r.role] }, { key: 'return_paise', label: 'Working', export: r => rupees(r.return_paise) }, { key: 'books_paise', label: 'Books', export: r => rupees(r.books_paise) }, { key: 'difference_paise', label: 'Difference', export: r => rupees(r.difference_paise) }], rows: t.vs_books },
    ],
  });
  const mayExport = useCanExport();
  const keys = [
    { key: 'F8', label: 'ITC breakup', run: () => setBreakup(true), bar: true },
    { key: 'F10', label: 'Record as filed', run: record, when: () => can('compliance') && Boolean(data?.item), bar: true },
    { key: 'Alt+A', label: 'Update the ARN', run: record, when: () => can('compliance') && Boolean(data?.item) },
    { key: 'Ctrl+E', label: 'Excel', run: () => { const sp = spec(); if (sp) excel(sp); }, when: () => mayExport, bar: true },
  ];
  useGaHotkeys(keys, { scope: 'GSTR-3B' });
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <PeriodSelect value={period} onChange={setPeriod} choices={choices} />
        {mayExport && <div className="ml-auto"><ExportMenu build={spec} label="Excel / PDF (Ctrl+E)" /></div>}
      </div>
      <LoadNotice failed={failed} shown={Boolean(data)} what="GSTR-3B" onRetry={reload} />
      {data && <ReturnItem item={data.item} onRecord={setRecording} />}
      <ReturnLinkBar form="GSTR3B" period={period} ready={Boolean(data)} />
      {data?.lock_note && <Note>{data.lock_note}</Note>}
      {t && <Section title="3.1 Outward supplies and inward supplies liable to reverse charge"><SectionTable rows={r31} countLabel={null} /></Section>}
      {t && t.t32.length > 0 && (
        <Section title="3.2 Inter-State supplies to unregistered persons">
          <SectionTable countLabel={null} columns={[['taxable_value_paise', 'Taxable value'], ['igst_paise', 'IGST']]}
            rows={t.t32.map(x => ({ key: x.place_of_supply, label: `Place of supply ${x.place_of_supply}`, ...x, ids: x.voucher_ids }))} />
        </Section>
      )}
      {t && <Section title="4 Eligible ITC (as the books hold it; GSTR-2B decides on the portal)"><SectionTable rows={r4} countLabel={null} columns={HEAD_COLS.slice(1)} /></Section>}
      {t && (
        <Section title="3B against the books' tax ledgers">
          <DataTable dense rows={t.vs_books} getRowId={r => r.role} serialNumber={false} columns={[
            { key: 'role', label: 'Ledger', card: 'title', render: r => ROLE_NAMES[r.role] },
            { key: 'return_paise', label: 'Working', align: 'right', render: r => <Money paise={r.return_paise} /> },
            { key: 'books_paise', label: 'Books', align: 'right', render: r => <Money paise={r.books_paise} /> },
            { key: 'difference_paise', label: 'Difference', align: 'right', render: r => <span className={r.difference_paise ? 'font-semibold text-red-600' : 'text-slate-400'}><Money paise={r.difference_paise} drcr /></span> },
          ]} />
        </Section>
      )}
      <PreparedNote />
      <KeyBar bindings={keys} sticky={false} />
      {breakup && t && (
        <Drawer open onClose={() => setBreakup(false)} width="lg" title={`ITC breakup · ${t.period.label}`} subtitle="Table 4 and the rule 37 reversals behind it">
          <SectionTable rows={r4} countLabel={null} columns={HEAD_COLS.slice(1)} />
          <h4 className="mb-2 mt-4 text-xs font-semibold uppercase tracking-wider text-slate-500">Rule 37 — unpaid after 180 days</h4>
          {t.r37.length ? (
            <ul className="space-y-1 text-sm">{t.r37.map(x => <li key={x.voucher_id}><Drill ids={[x.voucher_id]} title={x.number}>{x.number}</Drill> · {x.supplier} · {x.days} days · reverse <Money paise={x.reverse_paise} /></li>)}</ul>
          ) : <p className="text-sm text-slate-400">None in this period.</p>}
        </Drawer>
      )}
      {recording && <RecordFiledModal item={recording} onClose={() => setRecording(null)} onDone={bump} />}
    </div>
  );
}

// ── GSTR-2B and IMS ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

function ImsModal({ target, onClose, onDone }) {
  const { book } = useCompliance();
  const toast = useToast();
  const { problems, attempt } = useFormWrite();
  const doc = target.portal ?? target.books;
  const [action, setAction] = useState(target.ims || 'accept');
  const [reduction, setReduction] = useState('unknown');
  const [reason, setReason] = useState('');
  const save = async () => {
    const body = { book_id: book.id, supplier_gstin: doc.supplier_gstin, doc_type: doc.doc_type, doc_no: doc.doc_no, doc_date: doc.doc_date || null,
      voucher_id: target.books?.voucher_id ?? null, action, itc_reduction: doc.doc_type === 'credit_note' ? reduction : null, reason: reason || null };
    if (await attempt(() => api.post('/general-accounting/gst/ims', body))) { toast?.success(`${GA_IMS[action]} — recorded here`); onDone(); onClose(); }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Accept', run: save, inInputs: true }], { scope: 'IMS' });
  return (
    <Modal open onClose={onClose} title={`IMS action · ${doc.doc_no}`}
      footer={<><Button variant="secondary" onClick={onClose}>Quit (Esc)</Button><Button onClick={save}>Accept (Ctrl+A)</Button></>}>
      <div className="space-y-3">
        <Note>Recorded in General Accounting. On the GST portal the action is taken there by hand, or sent with Send actions (GSTR-2B &amp; IMS) while the
          GST link is on.</Note>
        <p className="text-sm"><span className="font-mono">{doc.supplier_gstin}</span> · {doc.supplier_name || ''} · {doc.doc_type.replace('_', ' ')} {doc.doc_no}</p>
        <Field label="Action" hint={problems.action}>
          <Select value={action} onChange={e => setAction(e.target.value)} options={Object.entries(GA_IMS).map(([value, label]) => ({ value, label: value === 'accept' ? 'Accept' : value === 'reject' ? 'Reject' : 'Keep pending' }))} />
        </Field>
        {doc.doc_type === 'credit_note' && (
          <Field label="Does the credit note ask for an ITC reduction?">
            <Select value={reduction} onChange={e => setReduction(e.target.value)} options={[{ value: 'required', label: 'Yes' }, { value: 'not_required', label: 'No' }, { value: 'unknown', label: 'To confirm' }]} />
          </Field>
        )}
        <Field label={action === 'reject' ? 'Why is it rejected? (required)' : 'Note'} hint={problems.reason}><Textarea value={reason} onChange={e => setReason(e.target.value)} /></Field>
        {problems.form && <p className="text-sm font-medium text-red-600">{problems.form}</p>}
      </div>
    </Modal>
  );
}

function Gstr2bView({ period: shared, setPeriod }) {
  const { book, can, version, bump } = useCompliance();
  const toast = useToast();
  const choices = usePeriodChoices({ quarters: false });
  const period = monthOf(shared);
  const [selected, setSelected] = useState(null);
  const [ims, setIms] = useState(null);
  const [busy, setBusy] = useState(false);
  const { data, failed, reload } = useReport(`/general-accounting/gst/gstr2b?${new URLSearchParams({ book: String(book.id), period })}`, version);
  const rows = (data?.match?.rows ?? []).map((r, i) => ({ ...r, _id: i }));
  useShareDocuments(() => docsOf((data?.match?.rows ?? []).filter(r => r.books).map(r => ({ ...r.books, voucher_date: r.books.doc_date, party_name: r.books.supplier_name, party_gstin: r.books.supplier_gstin }))), [data]);
  const bring = async e => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    try {
      const { format, data: raw } = await readTableFile(file);
      const read = gaRead2b(raw);
      if (read.problems.length && !read.lines.length) { toast?.error(read.problems[0]); return; }
      const r = await api.post('/general-accounting/gst/gstr2b/import', { book_id: book.id, period_key: period, file_name: file.name, file_sha256: await sha256Of(file),
        source_format: format === 'txt' ? 'csv' : format, lines: read.lines });
      (r.warnings || []).forEach(w => toast?.info(w));
      toast?.success(`${read.lines.length} documents brought in${read.problems.length ? ` (${read.problems.length} rows could not be read)` : ''}`);
      bump();
    } catch (err) { if (!err?.status) toast?.error(`The file could not be read: ${err?.message || err}`); } finally { setBusy(false); }
  };
  const openIms = r => { if (!can('compliance')) return; const doc = r?.portal ?? r?.books; if (doc?.supplier_gstin) setIms(r); };
  const keys = [
    { key: 'Alt+S', label: 'Set the status (IMS)', run: () => (selected ? openIms(selected) : toast?.info('Pick a line first')), when: () => can('compliance'), bar: true },
    { key: 'F10', label: 'IMS action', run: () => (selected ? openIms(selected) : toast?.info('Pick a line first')), when: () => can('compliance') },
  ];
  useGaHotkeys(keys, { scope: 'GSTR-2B match' });
  const sm = data?.match?.summary;
  const tax = x => (x ? x.igst_paise + x.cgst_paise + x.sgst_paise + x.cess_paise : null);
  const columns = [
    { key: 'status', label: 'Match', card: 'title', render: r => <span className={`whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-semibold ${r.status === 'matched' ? 'bg-emerald-50 text-emerald-700' : r.status === 'books_only' || r.status === 'amount_differs' ? 'bg-red-50 text-red-700' : 'bg-amber-50 text-amber-800'}`}>{GA_MATCH_LABELS[r.status]}</span> },
    { key: 'supplier', label: 'Supplier', card: 'subtitle', render: r => <span>{(r.portal ?? r.books).supplier_name || ''} <span className="font-mono text-xs text-slate-500">{(r.portal ?? r.books).supplier_gstin}</span></span> },
    { key: 'doc', label: 'Document', render: r => <span className="whitespace-nowrap">{(r.portal ?? r.books).doc_no}</span> },
    { key: 'voucher', label: 'In the books', render: r => (r.books ? <Drill ids={[r.books.voucher_id]} title={r.books.number}>{r.books.number}</Drill> : <span className="text-slate-400">—</span>) },
    { key: 'books_tax', label: 'Tax (books)', align: 'right', render: r => (r.books ? <Money paise={tax(r.books)} /> : '—') },
    { key: 'portal_tax', label: 'Tax (GSTR-2B)', align: 'right', render: r => (r.portal ? <Money paise={tax(r.portal)} /> : '—') },
    { key: 'at_risk_paise', label: 'ITC at risk', align: 'right', render: r => (r.at_risk_paise ? <span className="font-semibold text-red-600"><Money paise={r.at_risk_paise} /></span> : '—') },
    { key: 'ims', label: 'IMS', render: r => (r.ims ? GA_IMS[r.ims] : '—') },
  ];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <PeriodSelect value={period} onChange={setPeriod} choices={choices} />
        {can('compliance') && (
          <label className={`ml-auto inline-flex cursor-pointer items-center gap-2 rounded-full border border-white/75 bg-white/70 px-4 py-2 text-sm font-semibold shadow-sm hover:text-[#007AFF] ${busy ? 'opacity-50' : ''}`}>
            <Upload size={15} /> Bring in the GSTR-2B file
            <input type="file" accept=".json,.xlsx,.csv" className="hidden" disabled={busy} onChange={bring} />
          </label>
        )}
      </div>
      <Note tone="quiet">Download GSTR-2B from the GST portal and bring it in here (JSON or the portal's Excel), or, with the GST link on, pull it from
        the portal below.</Note>
      <Gstr2bLinkBar period={period} ready={Boolean(data)} onRecordIms={doc => { if (can('compliance')) setIms({ portal: doc, books: null, ims: doc.recorded?.action ?? null }); }} />
      <LoadNotice failed={failed} shown={Boolean(data)} what="GSTR-2B" onRetry={reload} />
      {data && !data.import && <Note tone="warn">No GSTR-2B for {gaPeriodOf(period)?.label} yet: every purchase below counts as in the books only.</Note>}
      {sm && (
        <KpiRow cols={5}>
          <KpiCard compact label="Matched" value={sm.matched} icon={ShieldCheck} />
          <KpiCard compact label="Amounts differ" value={sm.amount_differs} icon={AlertTriangle} />
          <KpiCard compact label="Books only" value={sm.books_only} icon={ShieldAlert} />
          <KpiCard compact label="GSTR-2B only" value={sm.portal_only} />
          <KpiCard compact label="ITC at risk" value={<Money paise={sm.at_risk_paise} />} tone={sm.at_risk_paise ? 'danger' : undefined} />
        </KpiRow>
      )}
      <DataTable columns={columns} rows={rows} getRowId={r => r._id} onRowClick={r => { setSelected(r); openIms(r); }}
        empty={data ? 'No inward documents in the books or the file for this month.' : 'Loading…'} exportName={book.can_export ? `GSTR-2B match — ${book.name}` : undefined} />
      {data?.test && <Gstr2bTestPulls test={data.test} />}
      {data && <Note tone="quiet">{data.format_note}</Note>}
      <KeyBar bindings={keys} sticky={false} />
      {ims && <ImsModal target={ims} onClose={() => setIms(null)} onDone={bump} />}
    </div>
  );
}

// ── e-Invoice and e-way bill ─────────────────────────────────────────────────────────────────────────────────────────────────────

function DocsView({ kind, period: shared, setPeriod }) {
  const { book, version } = useCompliance();
  const toast = useToast();
  const choices = usePeriodChoices({ quarters: false });
  const period = monthOf(shared);
  const [toFill, setToFill] = useState(null);
  const p = gaPeriodOf(period);
  const base = kind === 'einvoice' ? 'einvoice' : 'ewaybill';
  const { data, failed, reload } = useReport(p ? `/general-accounting/gst/${base}?${new URLSearchParams({ book: String(book.id), from: p.from, to: p.to })}` : null, version);
  const mayExport = useCanExport();
  const offline = async () => {
    if (!mayExport) { toast?.info('This login may not export from these books.'); return; }
    try {
      const r = await api.post(`/general-accounting/gst/${base}/export`, { book_id: book.id, from: p.from, to: p.to });
      downloadJson(r.file_name, r.json);
      if (r.to_fill) setToFill(r.to_fill);
      toast?.success('JSON downloaded — format to confirm');
    } catch { /* said */ }
  };
  const keys = [{ key: 'X', label: 'Offline file (JSON)', run: offline, when: () => mayExport, bar: true }];
  useGaHotkeys(keys, { scope: 'e-Invoice & e-Way Bill' });
  const docs = data?.docs ?? [];
  useShareDocuments(() => docsOf(data?.docs), [data]);
  const columns = [
    { key: 'number', label: 'Invoice', card: 'title', render: r => <Drill ids={[r.voucher_id]} title={r.number}>{r.number}</Drill> },
    { key: 'voucher_date', label: 'Date', card: 'metric' },
    { key: 'party_name', label: 'Party', card: 'subtitle' },
    { key: 'party_gstin', label: 'GSTIN', render: r => <span className="font-mono text-xs">{r.party_gstin || 'Unregistered'}</span> },
    { key: 'total_paise', label: 'Value', align: 'right', render: r => <Money paise={r.total_paise} /> },
    { key: 'needs', label: kind === 'einvoice' ? 'IRN needed' : 'e-Way bill needed', render: r => (r.needs == null ? 'To confirm' : r.needs ? 'Yes' : 'No') },
    ...(kind === 'einvoice' ? [{ key: 'window_ends', label: 'Report by', render: r => (r.window_ends ? <span className={r.past_window ? 'font-semibold text-red-600' : ''}>{r.window_ends}{r.past_window ? ' (past)' : ''}</span> : '—') }]
      : [{ key: 'why', label: 'Why', card: 'detail' }]),
  ];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <PeriodSelect value={period} onChange={setPeriod} choices={choices} label="Month" />
        {mayExport && <Button size="sm" variant="secondary" className="ml-auto" onClick={offline}>Offline file · JSON (X)</Button>}
      </div>
      {kind === 'einvoice' && data?.applies && <Note tone={data.applies.state === 'required' ? 'info' : 'warn'}>{data.applies.why}</Note>}
      {kind === 'ewaybill' && data && !data.rule && <Note tone="warn">The e-way bill threshold rule (IN.GST.EWB.THRESHOLD) is not active: review it in Rules.</Note>}
      <LoadNotice failed={failed} shown={Boolean(data)} what={kind === 'einvoice' ? 'the e-invoice list' : 'the e-way bill list'} onRetry={reload} />
      <DataTable columns={columns} rows={docs} getRowId={r => r.voucher_id} empty={data ? 'No outward invoices this month.' : 'Loading…'}
        exportName={book.can_export ? `${kind === 'einvoice' ? 'e-Invoice' : 'e-Way bill'} list — ${book.name}` : undefined} />
      {data && <Note tone="quiet">{data.format_note}</Note>}
      <PreparedNote />
      <KeyBar bindings={keys} sticky={false} />
      {toFill && (
        <Drawer open onClose={() => setToFill(null)} title="Fields to fill before upload" subtitle="The books do not hold these: complete them in the portal's tool">
          <ul className="space-y-2 text-sm">{toFill.map(t => <li key={t.number}><b>{t.number}</b>: {t.to_fill.join('; ') || 'nothing'}</li>)}</ul>
        </Drawer>
      )}
    </div>
  );
}

// ── GSTR-9 ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

function Gstr9View() {
  const { book, version, bump } = useCompliance();
  const { date } = useGaPeriod();
  const choices = usePeriodChoices({ quarters: false, months: false, years: true });
  const [fy, setFy] = useState(() => defaultPeriod(date, 'year'));
  const [recording, setRecording] = useState(null);
  const { data, failed, reload } = useReport(`/general-accounting/gst/gstr9?${new URLSearchParams({ book: String(book.id), fy })}`, version);
  useDocuments(data);
  const t = data;
  const line = (key, label, h, extra = {}) => ({ key, label, ...h, ids: h.voucher_ids, ...extra });
  return (
    <div className="space-y-4">
      <PeriodSelect value={fy} onChange={setFy} choices={choices} label="Financial year" />
      <LoadNotice failed={failed} shown={Boolean(data)} what="GSTR-9" onRetry={reload} />
      {t && <ReturnItem item={t.item} onRecord={setRecording} />}
      {t && (
        <>
          <Section title="4 Outward supplies on which tax is payable"><SectionTable countLabel={null} rows={[
            line('a', '4A Supplies made to unregistered persons (B2C)', t.t4.a_b2c), line('b', '4B Supplies made to registered persons (B2B)', t.t4.b_b2b),
            line('c', '4C Exports on payment of tax', t.t4.c_exports_with_tax), line('d', '4D Supplies to SEZ on payment of tax', t.t4.d_sez_with_tax),
            line('f', '4F Advances on which tax is paid, invoice not issued (11A less 11B)', t.t4.f_advances ?? gaZeroHeads()),
            line('g', '4G Inward supplies on which tax is paid on reverse charge', t.t4.g_reverse_charge_inward), line('i', '4I Credit notes (−)', t.t4.i_credit_notes),
            line('j', '4J Debit notes (+)', t.t4.j_debit_notes), line('n', '4N Total', t.t4.n_total, { total: true })]} /></Section>
          <Section title="5 Outward supplies on which tax is not payable"><SectionTable countLabel={null} columns={[['taxable_value_paise', 'Taxable value']]} rows={[
            line('a', '5A Exports without payment of tax', t.t5.a_exports_without_tax), line('b', '5B Supplies to SEZ without payment of tax', t.t5.b_sez_without_tax),
            line('d', '5D Exempted', t.t5.d_exempt), line('e', '5E Nil-rated', t.t5.e_nil), line('f', '5F Non-GST supply', t.t5.f_non_gst)]} /></Section>
          <Section title="6 ITC availed (from the books)"><SectionTable countLabel={null} columns={HEAD_COLS.slice(1)} rows={[
            line('ig', 'Inputs and capital goods (the books do not tell them apart)', t.t6.inputs_and_capital_goods), line('is', 'Input services', t.t6.input_services),
            line('rc', 'Reverse charge', t.t6.reverse_charge), line('im', 'Import of goods', t.t6.import_goods)]} /></Section>
          <Section title="7 ITC reversed or ineligible"><SectionTable countLabel={null} columns={HEAD_COLS.slice(1)} rows={[
            line('b', 'Section 17(5) (blocked, as the books mark it)', t.t7.blocked_17_5), line('i', 'Ineligible', t.t7.ineligible)]} /></Section>
          <Section title="17 HSN summary of outward supplies"><SectionTable countLabel={null} rows={t.t17.map(h => line(`${h.hsn_sac}-${h.rate}`, `${h.hsn_sac || '(no HSN)'} at ${h.rate ?? '—'}%`, h))} /></Section>
          <Section title="18 HSN summary of inward supplies"><SectionTable countLabel={null} rows={t.t18.map(h => line(`${h.hsn_sac}-${h.rate}`, `${h.hsn_sac || '(no HSN)'} at ${h.rate ?? '—'}%`, h))} /></Section>
          <Note tone="quiet">{t.note}</Note>
        </>
      )}
      <PreparedNote />
      {recording && <RecordFiledModal item={recording} onClose={() => setRecording(null)} onDone={bump} />}
    </div>
  );
}

const VIEWS = [
  { key: 'gstr1', label: 'GSTR-1' }, { key: 'gstr1a', label: 'GSTR-1A' }, { key: 'gstr3b', label: 'GSTR-3B' }, { key: 'gstr2b', label: 'GSTR-2B & IMS' },
  { key: 'einvoice', label: 'e-Invoice' }, { key: 'ewaybill', label: 'e-Way bill' }, { key: 'gstr9', label: 'GSTR-9' },
];

// A month for the screens that work by month: the month itself, or a quarter's last month.
const monthOf = key => { const p = gaPeriodOf(key); return p ? p.months[p.months.length - 1] : key; };

export default function GstTab() {
  const { date } = useGaPeriod();
  const [view, setView] = useState('gstr1');
  // One period for the GST screens, so moving between GSTR-1, 3B and 2B keeps it.
  const [period, setPeriod] = useState(() => defaultPeriod(date));
  const shared = { period, setPeriod };
  return (
    <div className="space-y-4">
      <div className="no-print"><SubTabs views={VIEWS} active={view} onChange={setView} /></div>
      {view === 'gstr1' && <Gstr1View {...shared} />}
      {view === 'gstr1a' && <Gstr1aView />}
      {view === 'gstr3b' && <Gstr3bView {...shared} />}
      {view === 'gstr2b' && <Gstr2bView {...shared} />}
      {view === 'einvoice' && <DocsView kind="einvoice" {...shared} />}
      {view === 'ewaybill' && <DocsView kind="ewaybill" {...shared} />}
      {view === 'gstr9' && <Gstr9View />}
    </div>
  );
}
