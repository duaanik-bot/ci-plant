// Compliance › Tax codes › HSN/SAC — the head of the panel: GSTN's HSN/SAC list in use, and a new file of it brought in (design
// docs/superpowers/specs/2026-11-21-ga-gateway-ledgers-hsn-incometax-design.md §D, plan Task 3).
//
//   <HsnDirectoryHead bookId canChange version />
//
// The file in use ("HSN/SAC list: GSTN, file of 18 Nov 2026", the codes the list holds, who applied it) and the GST portal's own search.
// A person is named only for what was done from this book; a file checked or applied from another book says so, with no name (the list is
// every book's, its people their own book's: hsn.js gaHsnCheckedByText, gaHsnAppliedByText).
// For a login with the compliance right (canChange): Check for a new list — the server downloads GSTN's file, a plain download of a public
// file with nothing sent — and Upload the file — the same file, downloaded by hand from the GST portal: the way round a server that cannot
// reach GSTN; and a file waiting for review: what it changes, in counts and samples, what reading it noted, with Apply this list and Set it
// aside. Every file is reviewed before it is applied, and a code gone from a newer file is kept, marked inactive. A download that failed is
// said here, with Upload the file beside it and the link to GSTN's file; a file that is not GSTN's list, with what was wrong with it
// (api.js HANDLED_BY leaves both to this screen).
//
//   GET  /general-accounting/books/:bookId/hsn-directory
//   POST …/hsn-directory/check · …/hsn-directory/upload { file_name, content_base64 } · …/hsn-directory/loads/:id/apply · …/discard
//
// A list checked or applied by another login is heard through ga_hsn_directory_loads (GA_HSN_TABLES). In a file of its own, not in
// TaxCodesTab.jsx, which keeps to its tabs (ruling, plan Task 3).
import { useRef, useState } from 'react';
import { api } from '../../../api.js';
import { Button, useToast } from '../../ui.jsx';
import useReport from '../useReport.js';
import useNoAnswer from '../useNoAnswer.js';
import { LoadNotice } from '../ReportParts.jsx';
import { gaFileBase64 } from '../collab/useRecordPanel.js';
import useRealtimeRefresh from '../../../lib/useRealtimeRefresh.js';
import { gaWhenText } from '../../../lib/general-accounting/setup.js';
import {
  GA_HSN_PORTAL_SEARCH, GA_HSN_SOURCE_URL, GA_HSN_TABLES, GA_HSN_UPLOAD_MAX_BYTES, gaHsnAppliedByText, gaHsnAppliedText, gaHsnCheckedByText,
  gaHsnDiffText, gaHsnFileText, gaHsnKindLabel, gaHsnNumber, gaHsnSourceText,
} from '../../../lib/general-accounting/hsn.js';
import { Note } from './parts.jsx';

const TOO_BIG = "That file is larger than 3 MB. GSTN's HSN/SAC file is about 0.7 MB: upload HSN_SAC.xlsx as it came from the GST portal.";

function Samples({ title, rows, total, render }) {
  if (!rows?.length) return null;
  return (
    <details className="rounded-lg border border-[#1D1D1F]/[0.06] bg-white/70 px-3 py-1.5">
      <summary className="cursor-pointer text-xs font-semibold text-slate-600">
        {title} · {gaHsnNumber(total)}{total > rows.length ? ` (the first ${rows.length} shown)` : ''}
      </summary>
      <ul className="mt-1 max-h-56 space-y-0.5 overflow-y-auto pb-1">
        {rows.map(r => <li key={r.code} className="flex gap-2 text-xs"><span className="w-[4.5rem] shrink-0 font-mono font-semibold">{r.code}</span><span className="min-w-0 flex-1 text-slate-600">{render(r)}</span></li>)}
      </ul>
    </details>
  );
}

export default function HsnDirectoryHead({ bookId, canChange, version }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const { data, failed, reload } = useReport(`/general-accounting/books/${bookId}/hsn-directory`, version);
  useRealtimeRefresh(reload, GA_HSN_TABLES);
  const [said, setSaid] = useState(null);         // what the last press came to: { tone, text, problems, upload }
  const [reading, setReading] = useState(false);  // an uploaded file on its way
  const picker = useRef(null);
  const current = data?.current ?? null;
  const pending = data?.pending ?? null;
  const counts = data?.counts ?? { goods: 0, services: 0, inactive: 0 };

  // A refusal this screen says itself, beside the buttons; any other has been toasted by api.js (a dropped connection by useNoAnswer).
  const refused = e => {
    noAnswer(e);
    if (e?.data?.code === 'GA_HSN_DOWNLOAD_FAILED') setSaid({ tone: 'warn', text: e.message, upload: true });
    else if (e?.data?.code === 'GA_HSN_BAD_FILE') setSaid({ tone: 'warn', text: e.message, problems: e.data.problems ?? [], upload: true });
  };
  const answered = r => {
    if (r.status === 'up_to_date') {
      setSaid({ tone: 'info', text: `Up to date (${gaHsnFileText(r.load)}).${r.waiting ? ' The file waiting for review below is left as it is.' : ''}` });
    } else {
      setSaid({ tone: 'info', text: `${gaHsnFileText(r.load)} is waiting for review below.${r.set_aside ? ' It takes the place of the file that was waiting.' : ''}` });
    }
  };
  const check = async () => {
    setSaid(null);
    try { answered(await api.post(`/general-accounting/books/${bookId}/hsn-directory/check`, {})); } catch (e) { refused(e); }
    await reload();
  };
  const chooseFile = () => picker.current?.click();
  const upload = async file => {
    setSaid(null);
    if (file.size > GA_HSN_UPLOAD_MAX_BYTES) { setSaid({ tone: 'warn', text: TOO_BIG }); return; }
    setReading(true);
    try {
      const content = await gaFileBase64(file);
      answered(await api.post(`/general-accounting/books/${bookId}/hsn-directory/upload`, { file_name: file.name, content_base64: content }));
    } catch (e) { refused(e); } finally { setReading(false); }
    await reload();
  };
  const applyIt = async () => {
    try {
      const r = await api.post(`/general-accounting/books/${bookId}/hsn-directory/loads/${pending.id}/apply`, {});
      toast?.success(`${gaHsnFileText(r.load)} applied`);
      setSaid({ tone: 'info', text: `Applied: ${gaHsnAppliedText(r.counts)}.` });
    } catch (e) { noAnswer(e); }
    await reload();
  };
  const setAside = async () => {
    try {
      await api.post(`/general-accounting/books/${bookId}/hsn-directory/loads/${pending.id}/discard`, {});
      toast?.success('Set aside');
      setSaid(null);
    } catch (e) { noAnswer(e); }
    await reload();
  };

  const diff = pending?.diff ?? null;
  const c = diff?.counts ?? {};
  return (
    <section className="space-y-2 rounded-2xl border border-[#1D1D1F]/[0.07] bg-white/70 p-3 text-sm">
      <LoadNotice failed={failed} shown={Boolean(data)} what="GSTN's HSN/SAC list" onRetry={reload} />
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">GSTN's HSN/SAC list</p>
          {current && (
            <>
              <p className="font-semibold text-[#1D1D1F]">{gaHsnSourceText(current)}</p>
              <p className="text-xs text-slate-500">
                {gaHsnNumber(counts.goods)} goods codes · {gaHsnNumber(counts.services)} service codes
                {counts.inactive ? ` · ${gaHsnNumber(counts.inactive)} no longer in GSTN's list, kept inactive` : ''}
                {current.decided_at ? ` · ${gaHsnAppliedByText(current)}, ${gaWhenText(current.decided_at)}` : ''}
              </p>
            </>
          )}
          {!current && data && (
            <p className="text-slate-600">
              Not loaded yet.{canChange ? " Check for a new list brings GSTN's file in; review it, then apply it." : ' Someone with the compliance right loads it.'}
            </p>
          )}
          {!data && !failed && <p className="text-slate-400">Loading…</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canChange && <Button size="sm" variant="secondary" onClick={check} disabled={reading}>Check for a new list</Button>}
          {canChange && <Button size="sm" variant="secondary" onClick={chooseFile} disabled={reading}>Upload the file</Button>}
          <a href={GA_HSN_PORTAL_SEARCH} target="_blank" rel="noopener noreferrer" className="text-xs font-medium text-brand-600 hover:underline">Verify on the GST portal ↗</a>
        </div>
      </div>
      <input ref={picker} type="file" className="hidden" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) upload(file); }} />
      {reading && <Note tone="quiet">Reading the file…</Note>}
      {said && (
        <Note tone={said.tone}>
          <p>{said.text}</p>
          {said.problems?.length > 0 && <ul className="mt-1 list-disc pl-4">{said.problems.map(p => <li key={p}>{p}</li>)}</ul>}
          {said.upload && canChange && (
            <p className="mt-1.5 flex flex-wrap items-center gap-2">
              <Button size="sm" variant="secondary" onClick={chooseFile} disabled={reading}>Upload the file</Button>
              <a href={GA_HSN_SOURCE_URL} target="_blank" rel="noopener noreferrer" className="font-medium text-brand-600 hover:underline">Download GSTN's file (HSN_SAC.xlsx) ↗</a>
            </p>
          )}
        </Note>
      )}
      {pending && (
        <div className="space-y-2 rounded-xl border border-sky-200 bg-sky-50/60 p-3">
          <div>
            <p className="font-semibold text-[#1D1D1F]">{gaHsnFileText(pending)} is waiting for review</p>
            <p className="text-xs text-slate-600">
              {gaHsnCheckedByText(pending)}, {gaWhenText(pending.created_at)} · the file holds
              {' '}{gaHsnNumber(pending.goods_count)} goods codes and {gaHsnNumber(pending.services_count)} service codes
            </p>
          </div>
          <p className="font-medium text-[#1D1D1F]">{gaHsnDiffText(pending.diff?.counts)}</p>
          <div className="space-y-1">
            <Samples title="Codes to add" rows={diff?.samples?.added} total={c.added} render={r => <>{r.description} <span className="text-slate-400">· {gaHsnKindLabel(r.kind)}</span></>} />
            <Samples title="Descriptions changed" rows={diff?.samples?.changed} total={c.changed} render={r => <><span className="text-slate-400 line-through">{r.from}</span> → {r.to}</>} />
            <Samples title="Codes gone (kept, marked inactive)" rows={diff?.samples?.gone} total={c.gone} render={r => r.description} />
            <Samples title="Codes back in the list" rows={diff?.samples?.back} total={c.back} render={r => r.description} />
          </div>
          {diff?.problems?.length > 0 && (
            <details className="text-xs text-slate-600">
              <summary className="cursor-pointer font-semibold">What reading the file noted · {diff.problems.length}</summary>
              <ul className="mt-1 list-disc space-y-0.5 pl-4">{diff.problems.map(p => <li key={p}>{p}</li>)}</ul>
            </details>
          )}
          <p className="text-xs text-slate-500">Apply writes the list in one go. A code gone from the file is kept, marked inactive — never deleted. Rates stay the book's own rules.</p>
          <div className="flex flex-wrap gap-2">
            {canChange && <Button size="sm" onClick={applyIt}>Apply this list</Button>}
            {canChange && <Button size="sm" variant="secondary" onClick={setAside}>Set it aside</Button>}
          </div>
        </div>
      )}
    </section>
  );
}
