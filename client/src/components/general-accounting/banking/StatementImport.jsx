// Import a bank statement (design 2026-11-20 §8.5; Tally's "I" on the bank reconciliation): a dialog in four steps, all in the browser
// until the last —
//   1. the file: a CSV (or text) export, or an Excel workbook (.xlsx; its first sheet). An old .xls is refused with the way out. The file's
//      SHA-256 is worked out here (banking.js gaSha256Hex), so the server can say "this very file came in before".
//   2. the columns: the account's saved mapping when this file's header is the one saved, else the header found by its words (Txn Date,
//      Narration, Withdrawal, Deposit, Balance, Dr/Cr…), else mapped by hand: a role for each column, the date format, the row the lines
//      start on. What every row reads as is shown as it is mapped, with the rows that cannot be read and why.
//   3. the check (POST …/bank-statements/check, nothing written): how many lines are new and how many the account holds already (those are
//      refused), whether this file was imported before, and which statements already cover part of its days.
//   4. the import (POST …/bank-statements): the new lines, and the mapping kept for the account.
// Keys: Ctrl+A goes on to the next step (and imports at the last), Esc quits.
//
// `start` is a file already in hand (anything with a name and arrayBuffer(): a statement the document inbox received and handed over,
// StatementsTab ?document=<id>): it is read at once, as if it had been chosen, and the person carries on from the columns.
import { useEffect, useRef, useState } from 'react';
import { FileSpreadsheet, FileUp, Loader2 } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, DataTable, Field, Input, Select, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaDateText, gaNewSaveKey } from '../../../lib/general-accounting/voucher.js';
import { gaSheetRows } from '../../../lib/general-accounting/tally.js';
import {
  GA_DATE_FORMATS, GA_STATEMENT_ROLES, gaAccountLabel, gaApplySavedMapping, gaFindStatementHeader, gaMappingProblem, gaParseCsv, gaSha256Hex,
  gaStatementLines, gaStatementSummary,
} from '../../../lib/general-accounting/banking.js';
import { Warnings } from './parts.jsx';

const ROLE_OPTIONS = [{ value: '', label: '—' }, ...GA_STATEMENT_ROLES.map(r => ({ value: r.key, label: r.label }))];
const cellText = cell => (cell == null ? '' : cell instanceof Date ? cell.toISOString().slice(0, 10) : String(cell).slice(0, 40));

export default function StatementImport({ account, onClose, onDone, start = null }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const [key] = useState(() => gaNewSaveKey());
  const [file, setFile] = useState(null);                 // { name, sha, rows }
  const [reading, setReading] = useState(false);
  const [problem, setProblem] = useState('');
  const [layout, setLayout] = useState(null);             // { header (index), mapping, first_row, date_format, source }
  const [check, setCheck] = useState(null);
  const [busy, setBusy] = useState(false);
  const picks = useRef(0);

  const choose = async picked => {
    if (!picked) return;
    const mine = ++picks.current;
    setProblem(''); setCheck(null); setLayout(null); setFile(null);
    const name = picked.name ?? 'statement';
    if (/\.xls$/i.test(name)) { setProblem('An old Excel file (.xls) can\'t be read here: open it in Excel and save it as .xlsx or .csv, then choose that.'); return; }
    setReading(true);
    try {
      const bytes = new Uint8Array(await picked.arrayBuffer());
      let rows;
      if (/\.xlsx$/i.test(name)) {
        const ExcelJS = (await import('exceljs')).default;
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(bytes.buffer);
        const sheet = workbook.worksheets[0];
        if (!sheet) throw new Error('That workbook has no sheet in it.');
        rows = gaSheetRows(sheet);
      } else {
        rows = gaParseCsv(new TextDecoder('utf-8').decode(bytes)).rows;
      }
      if (mine !== picks.current) return;
      if (!rows.length) throw new Error('The file has no rows.');
      const sha = gaSha256Hex(bytes);
      const saved = gaApplySavedMapping(rows, account.statement_mapping);
      const found = saved ? null : gaFindStatementHeader(rows);
      setFile({ name, sha, rows });
      setLayout(saved ? { header: saved.index, mapping: saved.mapping, first_row: saved.first_row, date_format: saved.date_format, source: 'saved' }
        : found ? { header: found.index, mapping: found.mapping, first_row: found.index + 1, date_format: 'auto', source: 'found' }
          : { header: 0, mapping: {}, first_row: 1, date_format: 'auto', source: 'hand' });
    } catch (e) {
      if (mine === picks.current) setProblem(e?.message ? `That file can't be read: ${e.message}` : "That file can't be read.");
    } finally { if (mine === picks.current) setReading(false); }
  };
  // A file handed over (the inbox's statement) is read once, as soon as the dialog opens.
  const started = useRef(false);
  useEffect(() => {
    if (!start || started.current) return;
    started.current = true;
    choose(start);
  }, [start]); // eslint-disable-line react-hooks/exhaustive-deps

  const read = file && layout ? gaStatementLines(file.rows, layout) : null;
  const mappingProblem = layout ? gaMappingProblem(layout.mapping) : null;
  const summary = read ? gaStatementSummary(read.lines) : null;
  const header = file && layout ? (file.rows[layout.header] ?? []) : [];
  const width = file ? Math.max(...file.rows.slice(0, 40).map(r => (Array.isArray(r) ? r.length : 0)), header.length) : 0;
  const setRole = (column, role) => setLayout(l => {
    const mapping = Object.fromEntries(Object.entries(l.mapping).filter(([r, c]) => c !== column && r !== role));
    if (role) mapping[role] = column;
    setCheck(null);
    return { ...l, mapping, source: 'hand' };
  });
  const body = () => ({
    bank_account_id: account.id, file_name: file.name, file_sha256: file.sha, lines: read.lines,
    mapping: { header: header.map(cellText), mapping: layout.mapping, date_format: layout.date_format, gap: Math.max(1, layout.first_row - layout.header) },
  });
  const doCheck = async () => {
    setBusy(true);
    try { setCheck(await api.post('/general-accounting/bank-statements/check', body())); } catch (e) { noAnswer(e); } finally { setBusy(false); }
  };
  const doImport = async () => {
    setBusy(true);
    try {
      const out = await api.post('/general-accounting/bank-statements', { ...body(), save_mapping: true, client_key: key });
      toast.success(`${out.statement.line_count} line${out.statement.line_count === 1 ? '' : 's'} imported into ${gaAccountLabel(account)}`);
      onDone(out);
    } catch (e) { noAnswer(e); } finally { setBusy(false); }
  };
  const canCheck = Boolean(read && !mappingProblem && read.lines.length);
  const next = () => { if (check && check.new_rows.length) return doImport(); if (canCheck) return doCheck(); return undefined; };
  const keys = [
    { key: 'Ctrl+A', label: check ? 'Import' : 'Check', run: next, inInputs: true, bar: true, when: () => !busy && canCheck && (!check || check.new_rows.length > 0) },
    { key: 'Esc', label: 'Quit', run: onClose, inInputs: true, bar: true },
  ];
  useGaHotkeys(keys, { scope: 'Statement import' });

  const preview = (read?.lines ?? []).slice(0, 200);
  return (
    <Modal open onClose={onClose} size="xl" title={`Import a statement into ${gaAccountLabel(account)}`}
      footer={<div className="flex w-full flex-wrap items-center justify-between gap-2"><KeyBar bindings={keys} sticky={false} />
        <span className="flex gap-2"><Button variant="secondary" onClick={onClose}>Cancel</Button>
          {!check && <Button onClick={doCheck} disabled={!canCheck || busy}>Check</Button>}
          {check && <Button data-accept onClick={doImport} disabled={busy || !check.new_rows.length}>{`Import ${check.new_rows.length} new line${check.new_rows.length === 1 ? '' : 's'}`}</Button>}</span></div>}>
      {!file ? (
        <label className="flex cursor-pointer items-center gap-3 rounded-2xl border-2 border-dashed border-slate-200 bg-slate-50/60 px-4 py-6 hover:border-blue-300 hover:bg-blue-50/40"
          onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); choose(e.dataTransfer.files?.[0]); }}>
          {reading ? <Loader2 size={22} className="shrink-0 animate-spin text-blue-500" /> : <FileUp size={22} className="shrink-0 text-slate-400" />}
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-semibold text-slate-600">{reading ? 'Reading…' : 'Choose the statement (CSV or Excel), or drop it here'}</span>
            <span className="block text-xs text-slate-400">Download it from the bank's site. It is read here, in the browser; only its lines are sent.</span>
          </span>
          <input type="file" accept=".csv,.txt,.xlsx,.xls" className="hidden" onChange={e => { choose(e.target.files?.[0]); e.target.value = ''; }} />
        </label>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <FileSpreadsheet size={18} className="text-emerald-600" /><span className="font-semibold">{file.name}</span>
            <span className="text-xs text-[#6E6E73]">{file.rows.length} rows · {layout.source === 'saved' ? 'read with the mapping saved for this account' : layout.source === 'found' ? 'columns found by their headings' : 'map the columns below'}</span>
            <button type="button" className="ml-auto text-xs font-semibold text-[#007AFF] hover:underline" onClick={() => { setFile(null); setLayout(null); setCheck(null); }}>Choose another file</button>
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Header row"><Input type="number" min={1} value={layout.header + 1} onChange={e => { const n = Math.max(1, Number(e.target.value) || 1); setCheck(null); setLayout(l => ({ ...l, header: n - 1, first_row: Math.max(l.first_row, n) })); }} /></Field>
            <Field label="Lines start on row"><Input type="number" min={1} value={layout.first_row + 1} onChange={e => { setCheck(null); setLayout(l => ({ ...l, first_row: Math.max(0, (Number(e.target.value) || 1) - 1) })); }} /></Field>
            <Field label="Dates are written"><Select value={layout.date_format} onChange={e => { setCheck(null); setLayout(l => ({ ...l, date_format: e.target.value })); }}
              options={GA_DATE_FORMATS.map(f => ({ value: f.key, label: f.label }))} /></Field>
          </div>
          <div className="overflow-x-auto rounded-xl border border-slate-200">
            <table className="min-w-full text-xs">
              <thead><tr>{Array.from({ length: width }, (_, c) => (
                <th key={c} className="min-w-[9rem] border-b border-slate-200 bg-slate-50 px-2 py-1.5 text-left font-semibold">
                  <div className="truncate text-[#6E6E73]" title={cellText(header[c])}>{cellText(header[c]) || `Column ${c + 1}`}</div>
                  <Select value={Object.keys(layout.mapping).find(r => layout.mapping[r] === c) ?? ''} onChange={e => setRole(c, e.target.value)} options={ROLE_OPTIONS} />
                </th>))}</tr></thead>
              <tbody>{file.rows.slice(layout.first_row, layout.first_row + 4).map((row, i) => (
                <tr key={i}>{Array.from({ length: width }, (_, c) => <td key={c} className="truncate border-b border-slate-100 px-2 py-1 text-[#515154]">{cellText(row?.[c])}</td>)}</tr>))}</tbody>
            </table>
          </div>
          {mappingProblem && <p className="text-sm font-medium text-red-600">{mappingProblem}</p>}
          {read && !mappingProblem && (
            <>
              <div className="flex flex-wrap gap-4 text-sm">
                <span><b>{read.lines.length}</b> lines read</span>
                {summary.from && <span>{gaDateText(summary.from)} to {gaDateText(summary.to)}</span>}
                {summary.opening_paise != null && <span>opening {gaFormatINR(summary.opening_paise)} · closing {gaFormatINR(summary.closing_paise)}</span>}
                {read.skipped > 0 && <span className="text-[#6E6E73]">{read.skipped} rows were not lines (blank, headings, totals)</span>}
              </div>
              {read.problems.length > 0 && (
                <Warnings list={[{ message: `${read.problems.length} row${read.problems.length === 1 ? '' : 's'} can't be read and will be left out. ${read.problems.slice(0, 4).map(p => p.message).join(' ')}` }]} />
              )}
              <DataTable rows={preview} getRowId={l => l.row_no} dense serialNumber={false} columns={[
                { key: 'row_no', label: 'Row', sortable: false },
                { key: 'txn_date', label: 'Date', sortable: false, render: l => gaDateText(l.txn_date) },
                { key: 'description', label: 'Description', sortable: false, render: l => <span className="block max-w-[22rem] truncate">{l.description ?? ''}</span> },
                { key: 'reference', label: 'Reference', sortable: false },
                { key: 'withdrawal_paise', label: 'Withdrawal', align: 'right', sortable: false, render: l => (l.withdrawal_paise ? gaFormatINR(l.withdrawal_paise) : '') },
                { key: 'deposit_paise', label: 'Deposit', align: 'right', sortable: false, render: l => (l.deposit_paise ? gaFormatINR(l.deposit_paise) : '') },
                { key: 'balance_paise', label: 'Balance', align: 'right', sortable: false, render: l => (l.balance_paise == null ? '' : gaFormatINR(l.balance_paise)) },
              ]} empty="No lines under this mapping." />
            </>
          )}
          {check && (
            <div className="space-y-2 rounded-xl border border-slate-200 bg-white/70 p-3 text-sm">
              <div><b>{check.new_rows.length}</b> new line{check.new_rows.length === 1 ? '' : 's'} · <b>{check.duplicate_rows.length}</b> already in the account's statements (left out)</div>
              <Warnings list={[
                ...check.same_file.map(s => ({ message: `This very file was imported on ${String(s.created_at).slice(0, 10)} by ${s.imported_by}${s.bank_account_id !== account.id ? ` into ${s.account_name}` : ''} (statement #${s.id}).` })),
                ...check.overlapping.map(s => ({ message: `Statement #${s.id} (${s.file_name}) already covers ${gaDateText(s.period_from)} to ${gaDateText(s.period_to)}: lines it holds are refused, the rest come in.` })),
              ]} />
              {!check.new_rows.length && <p className="font-medium text-red-600">Every line of this file is in the account's statements already: there is nothing to import.</p>}
            </div>
          )}
        </div>
      )}
      {problem && <p className="mt-2 text-sm font-medium text-red-600">{problem}</p>}
    </Modal>
  );
}
