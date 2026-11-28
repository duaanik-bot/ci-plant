// Data export: everything in the books, taken away (design 2026-11-20 §8.6; MASTER §4 rows A, C8). Route: /general-accounting/setup/data-export
// (and /setup/export, the route contract's). Props: { me, book, can, setBook, reloadMe }, as every page of the shell is given.
//
//   Reports           every report exports from its own screen: Excel, CSV, print (Ctrl+E, Ctrl+P), each recorded
//   Audit pack        one workbook for the auditor: the general ledger with its sources, the vouchers with their approvals, the audit
//                     log and the rules in force (POST /general-accounting/exports/audit-pack; capability `audit`)
//   The whole book    every General Accounting record of the book as one JSON file, read in one snapshot (POST …/exports/book; F6)
//   Local backup      scripts/ga-export.mjs: one CSV per table and a manifest, read-only, on the machine the database is on
//   Exports so far    who took what, when (GET …/exports/history)
// Every export is the grant's to allow (its can_export) and is written to the audit log before the file is sent.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Archive, ClipboardCheck, Download, FileSpreadsheet, HardDrive } from 'lucide-react';
import { Button, Checkbox, Field, Input, PageHeader, useToast } from '../../components/ui.jsx';
import useReport from '../../components/general-accounting/useReport.js';
import { gaDownload, gaScreenFree, gaShownKeys } from '../../components/general-accounting/reports/reportKit.jsx';
import KeyBar from '../../components/general-accounting/shell/KeyBar.jsx';
import { useGaHotkeys } from '../../lib/general-accounting/hotkeys.js';
import { useGaPeriod } from '../../lib/general-accounting/period.js';
import { gaIsValidDate } from '../../lib/general-accounting/fy.js';
import { GA_REPORT_GROUPS } from '../../lib/general-accounting/reports-ext.js';

const when = at => new Date(at).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

export default function DataExport({ book, can }) {
  const toast = useToast();
  const period = useGaPeriod();
  const [from, setFrom] = useState(period.from);
  const [to, setTo] = useState(period.to);
  const [files, setFiles] = useState(false);
  const [busy, setBusy] = useState(null);
  const [version, setVersion] = useState(0);
  const mayExport = book.can_export === true;
  const mayAudit = can('audit');
  const history = useReport(mayAudit ? `/general-accounting/exports/history?book=${book.id}` : null, version);

  const take = async (what, path, body) => {
    if (busy) return;
    setBusy(what);
    try {
      const name = await gaDownload(path, body);
      toast?.success(`${name} downloaded`);
      setVersion(n => n + 1);
    } catch (e) {
      toast?.error(e?.message || 'The export could not be made.');
    } finally { setBusy(null); }
  };
  const pack = () => take('pack', '/general-accounting/exports/audit-pack', { book_id: book.id, from, to });
  const whole = () => take('book', '/general-accounting/exports/book', { book_id: book.id, include_files: files });
  const ready = mayExport && mayAudit;
  const keys = [{ key: 'F6', label: 'Export the whole book now', run: whole, when: () => ready && !busy }];
  useGaHotkeys(keys.map(k => ({ ...k, when: () => gaScreenFree() && k.when() })), { scope: 'Data export' });

  const panel = (Icon, title, children) => (
    <section className="ci-form-panel">
      <div className="ci-form-panel-title"><span className="flex items-center gap-2"><Icon size={15} /> {title}</span></div>
      {children}
    </section>
  );

  return (
    <div>
      <PageHeader title="Data export" subtitle={`${book.name} · everything in the books, taken away`} />
      {!mayExport && <p className="mb-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">This login's access to the book doesn't include exporting. Ask the MD.</p>}
      <div className="grid gap-4 xl:grid-cols-2">
        {panel(FileSpreadsheet, 'Every report', (
          <>
            <p className="mb-2 text-sm text-[#515154]">Each report exports from its own screen — Excel and CSV with the book's letterhead, or printed (Ctrl+E, Ctrl+P). Every export is recorded.</p>
            <div className="flex flex-wrap gap-1.5">
              {GA_REPORT_GROUPS.flatMap(g => g.items).filter(t => !t.optional).map(t => (
                <Link key={t.key} to={`/general-accounting/reports/${t.key}`} className="rounded-full border border-[#1D1D1F]/[0.08] bg-white/60 px-2.5 py-1 text-xs font-semibold text-[#515154] hover:bg-white">{t.label}</Link>
              ))}
            </div>
          </>
        ))}
        {panel(ClipboardCheck, 'Audit pack', (
          <>
            <p className="mb-2 text-sm text-[#515154]">One workbook for the auditor: the general ledger with each entry's source document, the vouchers with who made, approved and posted them, the audit log of the period and the rules in force.</p>
            <div className="flex flex-wrap items-end gap-2">
              <Field label="From" className="w-44"><Input type="date" value={from} onChange={e => setFrom(e.target.value)} /></Field>
              <Field label="To" className="w-44"><Input type="date" value={to} onChange={e => setTo(e.target.value)} /></Field>
              <Button disabled={!ready || Boolean(busy) || !gaIsValidDate(from) || !gaIsValidDate(to) || from > to} onClick={pack}>
                <Download size={14} /> {busy === 'pack' ? 'Building…' : 'Download the audit pack'}
              </Button>
            </div>
            {!mayAudit && <p className="mt-2 text-xs text-[#6E6E73]">The audit pack is for the accountant, the approver, the admin, the owner and the auditor.</p>}
          </>
        ))}
        {panel(Archive, 'The whole book', (
          <>
            <p className="mb-2 text-sm text-[#515154]">Every General Accounting record of {book.name} as one JSON file — books, years, months, groups, ledgers, vouchers and their lines, taxes, bills, bank lines, rules, documents, the audit log — read in one snapshot. Restoring a book from it comes later (wave 2).</p>
            <div className="flex flex-wrap items-center gap-3">
              <Checkbox label="With the files of the documents (larger)" checked={files} onChange={e => setFiles(e.target.checked)} />
              <Button disabled={!ready || Boolean(busy)} onClick={whole}><Download size={14} /> {busy === 'book' ? 'Exporting…' : 'Export the whole book now'} <span className="text-[11px] opacity-70">F6</span></Button>
            </div>
          </>
        ))}
        {panel(HardDrive, 'Local backup', (
          <>
            <p className="mb-2 text-sm text-[#515154]">On the machine the database runs on, a backup of every General Accounting table — one CSV each and a manifest of row counts and checksums. It only reads, and it refuses a database that is not local unless told plainly that it is remote.</p>
            <pre className="overflow-x-auto rounded-xl bg-[#1D1D1F] px-3 py-2 font-mono text-xs text-white">node scripts/ga-export.mjs --out ./ga-backup</pre>
          </>
        ))}
      </div>
      {mayAudit && (
        <section className="mt-4 ci-data-panel overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <caption className="px-3 pt-3 text-left text-xs font-bold uppercase tracking-[0.08em] text-[#6E6E73]">Exports so far</caption>
            <thead><tr className="border-b border-[#1D1D1F]/[0.08] text-left text-[11px] uppercase tracking-[0.06em] text-[#86868B]">
              <th className="px-3 py-2">When</th><th className="px-3 py-2">Who</th><th className="px-3 py-2">What</th><th className="px-3 py-2">Format</th><th className="px-3 py-2 text-right">Rows</th><th className="px-3 py-2">File</th>
            </tr></thead>
            <tbody>
              {(history.data?.exports ?? []).length === 0 && <tr><td colSpan={6} className="px-3 py-8 text-center text-[#86868B]">{history.data ? 'Nothing has been exported from this book yet.' : 'Loading…'}</td></tr>}
              {(history.data?.exports ?? []).map(x => (
                <tr key={x.id} className="border-t border-[#1D1D1F]/[0.04]">
                  <td className="whitespace-nowrap px-3 py-1.5">{when(x.at)}</td><td className="px-3 py-1.5">{x.user_name}</td>
                  <td className="px-3 py-1.5">{x.report}{x.params?.from ? ` · ${x.params.from} to ${x.params.to}` : x.params?.to ? ` · as at ${x.params.to}` : ''}</td>
                  <td className="px-3 py-1.5 uppercase">{x.format}</td><td className="px-3 py-1.5 text-right tabular-nums">{x.rows ?? ''}</td>
                  <td className="max-w-[16rem] truncate px-3 py-1.5 text-xs text-[#6E6E73]">{x.file ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      <KeyBar bindings={gaShownKeys(keys)} />
    </div>
  );
}
