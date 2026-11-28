// Migration's first screen (design 2026-11-20 §8.8; master design rows A "Migration", B53, C1): bring masters and vouchers over from
// Tally (its XML export: All Masters, or the Day Book) or from a spreadsheet (the two templates offered here), and see the imports made
// before. A file is read in this browser (lib tally-xml.js — streaming, so a year's Day Book is read in pieces; intake/sheet.js for a
// spreadsheet) and its rows sent to POST /general-accounting/migration/imports, which stages and checks them; the import then opens
// (Migration?import=<id>) for its mapping, check, dry run, commit and reconciliation.
//
// Keys: Alt+T a Tally file, Alt+S a spreadsheet, Alt+M the mappings the book remembers; Enter opens an import of the list.
import { useMemo, useRef, useState } from 'react';
import { Database, Download, FileSpreadsheet, FileUp, Trash2 } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, DataTable, PageHeader, useToast } from '../../ui.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import useReport from '../useReport.js';
import ActionRail from '../shell/ActionRail.jsx';
import Drawer from '../shell/Drawer.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaReadTallyXmlFile, gaTallyUploadBody, gaTallyUseOf } from '../../../lib/general-accounting/tally-xml.js';
import { gaSheetRows } from '../../../lib/general-accounting/tally.js';
import { gaCsvRows, gaCsvText, gaSheetMasters, gaSheetTemplate, gaSheetUploadBody, gaSheetVouchers } from './sheet.js';
import { LinkText, dayText, gaScreenKeys, selectCls } from './parts.jsx';

const STAGE = Object.freeze({ staged: 'Checked', checked: 'Checked', committing: 'Committing', committed: 'Committed', discarded: 'Discarded' });
const PURPOSE = Object.freeze({ masters: 'Masters', vouchers: 'Vouchers', items: 'Items', orders: 'Orders' });
// An import's rows: its vouchers, its orders, its stock masters, or its groups and ledgers.
const rowsOf = i => {
  const c = i.summary?.counts ?? {};
  return c.vouchers ?? c.orders ?? (c.stock_items != null ? c.stock_items + (c.stock_groups ?? 0) + (c.units ?? 0) : (c.ledgers ?? 0) + (c.groups ?? 0));
};
const plural = (n, word) => `${(n ?? 0).toLocaleString('en-IN')} ${word}${n === 1 ? '' : 's'}`;

export function gaDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// A template as a workbook (ExcelJS, loaded when asked) or a CSV.
async function downloadTemplate(kind, format, partyGroup) {
  const t = gaSheetTemplate(kind, { partyGroup });
  if (format === 'csv') {
    gaDownload(new Blob([gaCsvText([t.columns, ...t.rows])], { type: 'text/csv;charset=utf-8' }), `general-accounting-${kind}-template.csv`);
    return;
  }
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(t.sheet);
  ws.addRow(t.columns).font = { bold: true };
  t.rows.forEach(r => ws.addRow(r));
  ws.columns.forEach((c, i) => { c.width = Math.max(12, Math.min(40, Math.max(...[t.columns[i], ...t.rows.map(r => r[i] ?? '')].map(v => String(v).length)) + 2)); });
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  const how = wb.addWorksheet('How to fill it');
  how.addRow(['How to fill the sheet']).font = { bold: true };
  t.notes.forEach(n => how.addRow([n]));
  how.addRow([]);
  how.addRow(['The example rows are invented (Demo): replace them with your own.']);
  how.getColumn(1).width = 110;
  gaDownload(new Blob([await wb.xlsx.writeBuffer()], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `general-accounting-${kind}-template.xlsx`);
}

// What a chosen Tally file holds, read here: { file, read, progress }.
function TallyCard({ book, can, onImported, onItems }) {
  const toast = useToast();
  const input = useRef(null);
  const [state, setState] = useState(null);
  const [sending, setSending] = useState(false);
  const choose = async file => {
    if (!file) return;
    setState({ file, read: null, progress: 0 });
    try {
      const read = await gaReadTallyXmlFile(file, { onProgress: p => setState(s => ({ ...s, progress: Math.round((100 * p.read) / Math.max(1, p.total)) })) });
      setState({ file, read, progress: 100 });
    } catch (e) {
      setState(null);
      toast.error(`That file could not be read: ${e.message}`);
    }
  };
  const send = async purpose => {
    setSending(true);
    try {
      const view = await api.post('/general-accounting/migration/imports', gaTallyUploadBody({ bookId: book.id, read: state.read, purpose, fileName: state.file.name }));
      toast.success(`${{ masters: 'Masters', items: 'Stock items', orders: 'Sales Orders', vouchers: 'Vouchers' }[purpose] ?? 'The file'} staged and checked`);
      onImported(view.import.id);
    } catch { /* api.js said why */ } finally { setSending(false); }
  };
  const r = state?.read;
  const dates = r?.vouchers?.map(v => v.date).filter(Boolean).sort() ?? [];
  // the Sales Orders among the vouchers (R26: their type, or that type's parent, says Sales Order): the orders import's
  const parents = new Map((r?.voucher_types ?? []).map(t => [String(t.name ?? '').trim().toLowerCase(), t.parent]));
  const orderCount = (r?.vouchers ?? []).filter(v => !v.deleted && gaTallyUseOf(v.tally_type, parents) === 'orders').length;
  return (
    <section className="ci-form-panel">
      <div className="ci-form-panel-title"><span className="flex items-center gap-2"><FileUp size={14} /> From Tally (XML)</span></div>
      <p className="text-sm text-[#6E6E73]">In Tally: Export › Masters (All Masters) or Day Book, as XML. Masters first, then the items (the Day Book carries them), then the orders, then the vouchers, so every ledger, item and order is there when an invoice names it.</p>
      <p className="mt-1 text-xs"><LinkText onClick={onItems}>Check the items</LinkText> <span className="text-[#86868B]">— Tally's stock items and parties against the ERP's</span></p>
      <input ref={input} id="ga-mig-tally" type="file" accept=".xml" className="hidden" onChange={e => choose(e.target.files?.[0])} />
      <Button className="mt-3" variant="secondary" onClick={() => input.current?.click()} disabled={!can('import')}><FileUp size={14} /> Choose a Tally file (Alt+T)</Button>
      {state && !r && <p className="mt-3 text-sm text-[#0064D2]">Reading {state.file.name}… {state.progress}%</p>}
      {r && (
        <div className="mt-3 space-y-2 text-sm">
          <p className="font-semibold">{state.file.name}{r.company ? ` — ${r.company}` : ''}</p>
          <p className="text-[#6E6E73]">{r.kind === 'empty' ? 'Nothing a migration takes is in it.' : [
            r.groups.length || r.ledgers.length ? `${plural(r.groups.length, 'group')}, ${plural(r.ledgers.length, 'ledger')}${r.voucher_types.length ? `, ${plural(r.voucher_types.length, 'voucher type')}` : ''}` : null,
            r.vouchers.length ? `${plural(r.vouchers.length, 'voucher')}${dates.length ? ` from ${dates[0]} to ${dates[dates.length - 1]}` : ''}${orderCount ? ` (${plural(orderCount, 'Sales Order entry').replace('entrys', 'entries')})` : ''}` : null,
            r.stock_items?.length ? `${plural(r.stock_items.length, 'stock item')}, ${plural(r.stock_groups.length, 'stock group')}, ${plural(r.units.length, 'unit')}` : null,
          ].filter(Boolean).join(' · ')}{Object.keys(r.counted).length ? ` · not imported: ${Object.entries(r.counted).map(([k, n]) => `${n} ${k.toLowerCase()}`).join(', ')}` : ''}</p>
          {r.problems.map(p => <p key={p} className="text-xs text-amber-700">{p}</p>)}
          <div className="flex flex-wrap gap-2">
            {(r.groups.length > 0 || r.ledgers.length > 0) && <Button onClick={() => send('masters')} disabled={sending}>Import the masters</Button>}
            {r.stock_items?.length > 0 && <Button variant="secondary" onClick={() => send('items')} disabled={sending}>Import the items</Button>}
            {orderCount > 0 && <Button variant="secondary" onClick={() => send('orders')} disabled={sending}>Import the orders</Button>}
            {r.vouchers.length > 0 && <Button variant={r.kind === 'both' ? 'secondary' : 'primary'} onClick={() => send('vouchers')} disabled={sending}>Import the vouchers</Button>}
          </div>
        </div>
      )}
    </section>
  );
}

function SheetCard({ book, can, partyGroup, onImported }) {
  const toast = useToast();
  const input = useRef(null);
  const [kind, setKind] = useState('vouchers');
  const [state, setState] = useState(null);
  const [sending, setSending] = useState(false);
  const choose = async file => {
    if (!file) return;
    try {
      let rows;
      if (/\.csv$/i.test(file.name)) rows = gaCsvRows(await file.text());
      else if (/\.xlsx$/i.test(file.name)) {
        const ExcelJS = (await import('exceljs')).default;
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(await file.arrayBuffer());
        rows = gaSheetRows(wb.worksheets[0]);
      } else { toast.error('Choose an .xlsx or a .csv file (an old .xls: save it as .xlsx first).'); return; }
      const read = kind === 'vouchers' ? gaSheetVouchers(rows) : gaSheetMasters(rows);
      setState({ file, read, kind });
    } catch (e) { toast.error(`That file could not be read: ${e.message}`); }
  };
  const send = async () => {
    setSending(true);
    try {
      const view = await api.post('/general-accounting/migration/imports', gaSheetUploadBody({ bookId: book.id, purpose: state.kind, fileName: state.file.name, read: state.read }));
      toast.success('Staged and checked');
      onImported(view.import.id);
    } catch { /* said */ } finally { setSending(false); }
  };
  const r = state?.read;
  return (
    <section className="ci-form-panel">
      <div className="ci-form-panel-title"><span className="flex items-center gap-2"><FileSpreadsheet size={14} /> From a spreadsheet</span></div>
      <p className="text-sm text-[#6E6E73]">Fill a template (Excel or CSV): one row per voucher line, or one row per group or ledger.</p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <select className={`${selectCls} w-auto`} value={kind} onChange={e => { setKind(e.target.value); setState(null); }} aria-label="What the sheet holds">
          <option value="vouchers">Vouchers</option><option value="masters">Masters</option>
        </select>
        <input ref={input} id="ga-mig-sheet" type="file" accept=".xlsx,.csv" className="hidden" onChange={e => choose(e.target.files?.[0])} />
        <Button variant="secondary" onClick={() => input.current?.click()} disabled={!can('import')}><FileSpreadsheet size={14} /> Choose a sheet (Alt+S)</Button>
      </div>
      <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-xs">
        <span className="text-[#86868B]">Templates:</span>
        {['vouchers', 'masters'].map(k => ['xlsx', 'csv'].map(f => (
          <LinkText key={`${k}-${f}`} onClick={() => downloadTemplate(k, f, partyGroup)}><Download size={11} className="mr-0.5 inline" />{k === 'vouchers' ? 'Vouchers' : 'Masters'} .{f}</LinkText>
        )))}
      </div>
      {r && (
        <div className="mt-3 space-y-2 text-sm">
          <p className="font-semibold">{state.file.name}</p>
          <p className="text-[#6E6E73]">{state.kind === 'vouchers' ? plural(r.vouchers.length, 'voucher') : `${plural(r.groups.length, 'group')}, ${plural(r.ledgers.length, 'ledger')}`}</p>
          {r.problems.map(p => <p key={p} className="text-xs text-amber-700">{p}</p>)}
          {(state.kind === 'vouchers' ? r.vouchers.length : r.groups.length + r.ledgers.length) > 0 && <Button onClick={send} disabled={sending}>Import it</Button>}
        </div>
      )}
    </section>
  );
}

export default function MigrationStart({ book, can, onOpen, onItems }) {
  const toast = useToast();
  const list = useReport(`/general-accounting/migration/imports?book=${book.id}`);
  const groups = useReport(`/general-accounting/books/${book.id}/groups`);
  const [mapsOpen, setMapsOpen] = useState(false);
  const maps = useReport(mapsOpen ? `/general-accounting/migration/maps?book=${book.id}` : null);
  const partyGroup = groups.data?.groups?.find(g => g.is_party && g.is_system)?.name ?? null;
  const imports = list.data?.imports ?? null;
  const forget = async m => {
    try { await api.del(`/general-accounting/migration/maps/${m.id}`); toast.success(`Forgot ${m.source_name}`); maps.reload(); } catch { /* said */ }
  };
  const keys = [
    { key: 'Alt+T', label: 'Tally file', run: () => document.getElementById('ga-mig-tally')?.click(), when: () => can('import'), rail: true, bar: true },
    { key: 'Alt+S', label: 'Spreadsheet', run: () => document.getElementById('ga-mig-sheet')?.click(), when: () => can('import'), rail: true, bar: true },
    { key: 'Alt+M', label: 'Saved mappings', run: () => setMapsOpen(true), rail: true },
    // Tally's "Export sample Excel files": both templates, as workbooks (the CSV copies are the links on the spreadsheet card).
    { key: 'Alt+L', label: 'Excel templates', hint: 'vouchers and masters', rail: true,
      run: async () => { await downloadTemplate('vouchers', 'xlsx', partyGroup); await downloadTemplate('masters', 'xlsx', partyGroup); } },
  ];
  useGaHotkeys(gaScreenKeys(keys), { scope: 'Migration' });
  const columns = useMemo(() => [
    { key: 'uploaded_at', label: 'Uploaded', card: 'metric', render: i => <div className="whitespace-nowrap text-xs"><div>{dayText(i.uploaded_at)}</div><div className="text-[#86868B]">{i.uploaded_by}</div></div> },
    { key: 'file', label: 'File', card: 'title', sortValue: i => i.file_names?.[0] ?? '', render: i => (
      <div className="min-w-0"><LinkText onClick={() => onOpen(i.id)}>{i.file_names?.[0] ?? `Import ${i.id}`}</LinkText>
        <div className="text-[11px] text-[#86868B]">{i.summary.source === 'sheet' ? 'Spreadsheet' : 'Tally'}{i.summary.company ? ` · ${i.summary.company}` : ''}</div></div>) },
    { key: 'purpose', label: 'Of', render: i => PURPOSE[i.purpose] ?? i.purpose },
    { key: 'rows', label: 'Rows', align: 'right', sortValue: rowsOf, render: i => <span className="tabular-nums">{rowsOf(i).toLocaleString('en-IN')}</span> },
    { key: 'state', label: 'Where it stands', card: 'status', sortable: false, render: i => {
      const c = i.summary.status_counts ?? {};
      return (
        <span className="text-xs">{i.status === 'discarded' ? 'Discarded' : STAGE[i.summary.stage] ?? 'Checked'}
          <span className="text-[#86868B]"> · {[c.imported ? `${c.imported} in` : null, c.ok ? `${c.ok} ready` : null, c.error ? `${c.error} errors` : null, c.duplicate ? `${c.duplicate} duplicates` : null].filter(Boolean).join(' · ') || '—'}</span></span>
      );
    } },
  ], [onOpen]);
  return (
    <div>
      <PageHeader title="Migration" subtitle={`${book.name} · masters and vouchers from Tally or a spreadsheet — mapped, checked and dry-run before anything is committed`} />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_13rem]">
        <div className="min-w-0 space-y-4">
          <div className="grid gap-4 md:grid-cols-2">
            <TallyCard book={book} can={can} onImported={onOpen} onItems={onItems} />
            <SheetCard book={book} can={can} partyGroup={partyGroup} onImported={onOpen} />
          </div>
          <p className="text-xs text-[#86868B]">Opening balances come in through Setup › Opening Balances (Tally's trial balance as at the day before the books begin); a masters import can hand its openings there. Nothing is posted until an import is committed by an Approver.</p>
          <LoadNotice failed={list.failed} shown={Boolean(imports)} what="the imports" onRetry={list.reload} />
          {imports && (
            <DataTable rows={imports} columns={columns} getRowId={i => i.id} onRowClick={i => onOpen(i.id)} keyboardSelect
              empty="No imports yet." exportName="Migration imports" defaultSort={{ key: 'uploaded_at', dir: 'desc' }} />
          )}
          <KeyBar bindings={keys} />
        </div>
        <ActionRail bindings={keys} title="Migration" />
      </div>
      <Drawer open={mapsOpen} onClose={() => setMapsOpen(false)} title="Saved mappings" subtitle="What the book remembers from one import to the next" width="lg">
        {!maps.data && <p className="text-sm text-[#86868B]">Loading…</p>}
        {maps.data && maps.data.maps.length === 0 && <p className="text-sm text-[#6E6E73]">Nothing yet: mappings are remembered as imports are mapped and committed.</p>}
        {maps.data && maps.data.maps.length > 0 && (
          <ul className="divide-y divide-[#1D1D1F]/[0.06] text-sm">
            {maps.data.maps.map(m => (
              <li key={m.id} className="flex items-center gap-2 py-2">
                <Database size={13} className="shrink-0 text-[#86868B]" />
                <span className="min-w-0 flex-1"><b>{m.source_name}</b> <span className="text-[#86868B]">({m.kind.replace('_', ' ')})</span> → {m.target_type ?? m.ledger_name ?? m.group_name}</span>
                {can('import') && <Button size="sm" variant="ghost" onClick={() => forget(m)} aria-label={`Forget ${m.source_name}`}><Trash2 size={13} /></Button>}
              </li>
            ))}
          </ul>
        )}
      </Drawer>
    </div>
  );
}
