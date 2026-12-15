// COA maker — on the COA Register page. Staff add the Tally sales-invoice PDFs and press Make COAs; Claude makes the
// COAs in the cloud exactly as the COA skill always has (server coa-maker.js), and the bar shows how far it has got.
// When it is done: every COA one by one, all of them as one ZIP, and the Drive folder; the finance team is mailed.
// Move to register files a finished job off the panel (nothing is deleted) so the panel is free for the next run;
// Filed jobs shows them again.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, auth, fmt } from '../../api.js';
import useFallbackRefresh from '../../lib/useFallbackRefresh.js';
import { Button, Field, Input, Modal, useToast } from '../ui.jsx';
import { AlertTriangle, Archive, ArchiveRestore, CheckCircle2, Download, ExternalLink, FileArchive, FilePlus2, FileText, Loader2, Mail, RotateCcw, Settings2, Sparkles, Trash2, X } from 'lucide-react';

const ACTIVE = new Set(['queued', 'working']);
const FINISHED = new Set(['done', 'failed', 'cancelled']);
const kb = n => `${Math.max(1, Math.round((n || 0) / 1024))} KB`;

async function fetchBlob(url) {
  const res = await fetch(`/api${url}`, { headers: auth.token ? { Authorization: `Bearer ${auth.token}` } : {} });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `The download failed (${res.status}).`);
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1];
  return { blob: await res.blob(), name };
}
function save(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// What the person sees in words, beside the bar.
function stateLine(j) {
  if (j.status === 'done') return { tone: 'ok', text: `Done — ${j.coas.length} COA${j.coas.length === 1 ? '' : 's'}${j.finished_at ? `, ${fmt.dt(j.finished_at)}` : ''}` };
  if (j.status === 'failed') return { tone: 'bad', text: j.error || 'Claude could not make the COAs.' };
  if (j.status === 'cancelled') return { tone: 'muted', text: 'Cancelled' };
  if (j.status === 'working') return { tone: 'run', text: j.progress || 'Claude is working' };
  if (j.fire_status === 'turn') return { tone: 'run', text: 'Waiting for the job before it to finish' };
  if (j.fire_status === 'not_linked') return { tone: 'bad', text: 'The COA maker is not linked to Claude yet — ask an admin.' };
  if (j.fire_status === 'failed') return { tone: 'bad', text: j.fire_error || 'Claude did not start — press Retry.' };
  return { tone: 'run', text: j.progress || 'Waiting for Claude to start' };
}
const toneCls = { ok: 'text-emerald-700', bad: 'text-red-700', run: 'text-brand-700', muted: 'text-slate-400' };

function Bar({ pct, status }) {
  const done = status === 'done';
  const bad = status === 'failed' || status === 'cancelled';
  return (
    <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      <div className={`h-full rounded-full transition-all duration-700 ${done ? 'bg-emerald-500' : bad ? 'bg-slate-300' : 'bg-brand-500'}`}
        style={{ width: `${Math.max(done ? 100 : 3, Math.min(100, pct || 0))}%` }} />
    </div>
  );
}

function SettingsModal({ open, onClose, onSaved }) {
  const toast = useToast();
  const [cfg, setCfg] = useState(null);
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    setToken('');
    api.get('/coa-maker/settings').then(c => { setCfg(c); setUrl(c.fire_url || ''); }).catch(e => toast.error(e.message));
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const saveLink = async () => {
    setBusy(true);
    try {
      const c = await api.put('/coa-maker/settings', { fire_url: url.trim(), token: token.trim() });
      setCfg(c);
      setToken('');
      toast.success('The COA maker is linked to Claude.');
      onSaved?.();
    } catch (e) { toast.error(e.message); } finally { setBusy(false); }
  };
  const setMailTest = async on => {
    setBusy(true);
    try {
      const c = await api.put('/coa-maker/settings', { mail_test: on });
      setCfg(c);
      toast.success(on ? 'Ready mails are marked [TEST] again.' : 'Ready mails now go out without [TEST].');
    } catch (e) { toast.error(e.message); } finally { setBusy(false); }
  };
  return (
    <Modal open={open} onClose={onClose} title="COA maker — link to Claude"
      footer={<><Button variant="secondary" onClick={onClose}>Close</Button>
        <Button onClick={saveLink} disabled={busy || !url.trim()}>{busy ? 'Saving…' : 'Save'}</Button></>}>
      <div className="space-y-3 text-sm">
        <p className="text-slate-500">
          The COA maker is a Claude scheduled task on the owner's account, started by CI Plant through its API trigger.
          In claude.ai open the task → <b>API trigger</b> → copy the URL, then <b>Generate token</b> and paste both here.
        </p>
        <Field label="Fire URL">
          <Input value={url} onChange={e => setUrl(e.target.value)} placeholder="https://api.anthropic.com/v1/claude_code/routines/trig_…/fire" />
        </Field>
        <Field label="Token" hint={cfg?.token_hint ? `Saved (${cfg.token_hint}) — paste a new one only to replace it.` : 'Shown once in claude.ai when generated.'}>
          <Input type="password" value={token} onChange={e => setToken(e.target.value)} autoComplete="off" placeholder={cfg?.token_hint ? `Token saved (${cfg.token_hint})` : 'sk-ant-…'} />
        </Field>
        {cfg && <div className={`text-xs font-semibold ${cfg.linked ? 'text-emerald-700' : 'text-amber-700'}`}>{cfg.linked ? 'Linked.' : 'Not linked yet.'}</div>}
        {cfg && (
          <div className="rounded-xl border border-slate-200 p-3 space-y-2">
            <div className="font-semibold text-slate-700">The "COAs ready" mail</div>
            <p className="text-slate-500">
              Sent by CI Plant from the company mailbox (mppchd) to <b>{cfg.mail_to}</b> when a job is done.
            </p>
            <label className="flex items-start gap-2 cursor-pointer">
              <input type="checkbox" className="mt-0.5" checked={!!cfg.mail_test} disabled={busy}
                onChange={e => setMailTest(e.target.checked)} />
              <span>
                <b>Test mode</b> — the subject starts with <b>[TEST]</b> and the mail says it is a test.
                Untick when the COA maker goes live.
              </span>
            </label>
          </div>
        )}
      </div>
    </Modal>
  );
}

function JobCard({ job, me, isAdmin, onChange, onFiled }) {
  const toast = useToast();
  const [busy, setBusy] = useState(null);
  const s = stateLine(job);
  const act = async (what, fn) => {
    setBusy(what);
    try { await fn(); await onChange(); } catch (e) { toast.error(e.message); } finally { setBusy(null); }
  };
  const one = c => act(c.coa_no, async () => {
    const { blob, name } = await fetchBlob(`/coa-maker/jobs/${job.id}/coas/${encodeURIComponent(c.coa_no)}/pdf?download=1`);
    save(blob, name || c.file_name);
  });
  const all = () => act('zip', async () => {
    const { blob, name } = await fetchBlob(`/coa-maker/jobs/${job.id}/zip`);
    save(blob, name || `COAs ${job.label}.zip`);
  });
  const mine = job.queued_by === me || isAdmin;
  const canRetry = job.status === 'queued' && ['failed', 'not_linked', 'turn', 'waiting'].includes(job.fire_status);
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-3 shadow-card">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <div className="text-sm font-bold text-slate-800">{job.label}</div>
        <div className="text-[11px] text-slate-400">{job.queued_by_name} · {fmt.dt(job.queued_at || job.created_at)} · {job.invoices.length} invoice{job.invoices.length === 1 ? '' : 's'}</div>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {job.status === 'done' && job.coas.length > 0 && job.can_download && (
            <Button size="sm" onClick={all} disabled={busy === 'zip'}>
              <FileArchive size={13} /> {busy === 'zip' ? 'Preparing…' : `Download all (${job.coas.length})`}
            </Button>
          )}
          {job.folders.map((f, i) => (
            <a key={i} href={f.url} target="_blank" rel="noreferrer"
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-200 px-2.5 text-xs font-semibold text-brand-700 hover:bg-brand-50">
              <ExternalLink size={12} /> Drive{job.folders.length > 1 && f.invoice ? ` ${f.invoice.split('/').pop()}` : ''}
            </a>
          ))}
          {canRetry && mine && (
            <Button size="sm" variant="secondary" onClick={() => act('retry', () => api.post(`/coa-maker/jobs/${job.id}/retry`))} disabled={!!busy}>
              <RotateCcw size={13} /> Retry
            </Button>
          )}
          {FINISHED.has(job.status) && mine && !job.archived_at && (
            <Button size="sm" variant="secondary" disabled={!!busy}
              title={job.status === 'done' ? 'Clear this job off the panel — its COAs stay in the register below, nothing is deleted' : 'Clear this job off the panel — nothing is deleted'}
              onClick={() => act('archive', async () => {
                const out = await api.post(`/coa-maker/jobs/${job.id}/archive`);
                if (job.status === 'done') {
                  toast.success(`${out.label} moved to the register — ${out.coa_nos.length} COA${out.coa_nos.length === 1 ? '' : 's'} in the table below.`);
                  onFiled?.(out);
                } else toast.success(`${out.label} cleared from the panel.`);
              })}>
              <Archive size={13} /> {job.status === 'done' ? 'Move to register' : 'Dismiss'}
            </Button>
          )}
          {job.archived_at && mine && (
            <Button size="sm" variant="secondary" disabled={!!busy} title="Show this job on the panel again"
              onClick={() => act('unarchive', () => api.post(`/coa-maker/jobs/${job.id}/unarchive`))}>
              <ArchiveRestore size={13} /> Back to panel
            </Button>
          )}
          {ACTIVE.has(job.status) && mine && (
            <Button size="sm" variant="secondary" disabled={!!busy}
              onClick={() => window.confirm(`Cancel ${job.label}? COAs Claude has already made stay in Drive.`)
                && act('cancel', () => api.post(`/coa-maker/jobs/${job.id}/cancel`))}>
              <X size={13} /> Cancel
            </Button>
          )}
        </div>
      </div>
      {job.status !== 'cancelled' && <div className="mt-2"><Bar pct={job.progress_pct} status={job.status} /></div>}
      <div className={`mt-1.5 flex items-center gap-1.5 text-xs font-semibold ${toneCls[s.tone]}`}>
        {s.tone === 'run' && <Loader2 size={12} className="animate-spin" />}
        {s.tone === 'ok' && <CheckCircle2 size={12} />}
        {s.tone === 'bad' && <AlertTriangle size={12} />}
        <span>{s.text}</span>
        {job.status !== 'done' && job.status !== 'cancelled' && job.progress_pct > 0 && <span className="text-slate-400">· {job.progress_pct}%</span>}
      </div>
      {job.status === 'done' && (
        <div className="mt-1 flex items-center gap-1 text-[11px] text-slate-400">
          <Mail size={11} />
          {job.mail_status === 'sent' ? `Mailed to ${job.mail_to}`
            : job.mail_status === 'waiting' || job.mail_status === 'sending' ? `Mail waiting${job.mail_error ? ` — ${job.mail_error}` : ''}`
              : job.mail_status === 'none' ? 'No mail' : `Mail not sent — ${job.mail_error || job.mail_status}`}
          {isAdmin && job.mail_status !== 'sent' && job.mail_status !== 'sending' && (
            <button type="button" className="ml-1 font-semibold text-brand-600 hover:underline"
              onClick={() => act('mail', () => api.post(`/coa-maker/jobs/${job.id}/mail`))}>Send again</button>
          )}
        </div>
      )}
      {job.coas.length > 0 && (
        <div className="mt-2 grid gap-1 sm:grid-cols-2">
          {job.coas.map(c => (
            <div key={c.coa_no} className="flex items-center gap-2 rounded-lg bg-slate-50 px-2 py-1.5 text-xs">
              <FileText size={13} className="shrink-0 text-brand-600" />
              <div className="min-w-0 flex-1">
                <div className="font-bold text-slate-700">{c.coa_no} <span className="font-normal text-slate-400">{c.invoice_no}</span></div>
                <div className="truncate text-[11px] text-slate-500" title={c.file_name}>{c.product || c.file_name}</div>
              </div>
              {job.can_download && (
                <Button size="sm" variant="secondary" onClick={() => one(c)} disabled={busy === c.coa_no} title={`Download ${c.file_name}`}>
                  <Download size={13} />
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
      {job.status === 'done' && job.summary && <div className="mt-2 whitespace-pre-line text-[11px] text-slate-500">{job.summary}</div>}
      {job.archived_at && (
        <div className="mt-1 flex items-center gap-1 text-[11px] text-slate-400">
          <Archive size={11} /> Moved to the register{job.archived_by ? ` by ${job.archived_by}` : ''}, {fmt.dt(job.archived_at)}
        </div>
      )}
      {isAdmin && job.session_url && ACTIVE.has(job.status) && (
        <a href={job.session_url} target="_blank" rel="noreferrer" className="mt-1 inline-block text-[11px] font-semibold text-brand-600 hover:underline">Watch the run in Claude</a>
      )}
    </div>
  );
}

export default function CoaMaker({ onFiled }) {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [draft, setDraft] = useState(null);          // { id, invoices: [...] } — the job taking invoices
  const [uploading, setUploading] = useState(0);
  const [starting, setStarting] = useState(false);
  const [settings, setSettings] = useState(false);
  const [drag, setDrag] = useState(false);
  const [filed, setFiled] = useState(null);           // the filed jobs, while "Filed jobs" is open
  const input = useRef(null);

  const load = useCallback(() => api.get('/coa-maker')
    .then(d => {
      setData(d); setError(null);
      const open = d.jobs.find(j => j.status === 'uploading' && j.queued_by === d.me);
      setDraft(open ? { id: open.id, invoices: open.invoices } : null);
    })
    .catch(e => setError(e.message)), []);
  const loadFiled = useCallback(() => api.get('/coa-maker?filed=1').then(d => setFiled(d.jobs)).catch(e => toast.error(e.message)), []); // eslint-disable-line react-hooks/exhaustive-deps
  const reload = useCallback(async () => { await load(); if (filed) await loadFiled(); }, [load, loadFiled, filed]);
  const running = !!data?.jobs.some(j => ACTIVE.has(j.status));
  // fast while a job runs (the bar), slow otherwise
  useFallbackRefresh(load, { intervalMs: running ? 4000 : 60000 });

  const addFiles = async files => {
    const pdfs = [...files].filter(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
    if (pdfs.length < files.length) toast.error('Only PDF invoices are taken — the rest were left out.');
    if (!pdfs.length) return;
    setUploading(n => n + pdfs.length);
    try {
      const id = draft?.id || (await api.post('/coa-maker/jobs')).id;
      for (const f of pdfs) {
        try { await api.upload(`/coa-maker/jobs/${id}/invoices`, f); } catch (e) { toast.error(`${f.name}: ${e.message}`); } finally { setUploading(n => n - 1); }
      }
    } catch (e) { toast.error(e.message); setUploading(0); }
    await load();
  };
  const remove = async inv => {
    try { await api.del(`/coa-maker/jobs/${draft.id}/invoices/${inv.id}`); await load(); } catch (e) { toast.error(e.message); }
  };
  const start = async () => {
    setStarting(true);
    try {
      const out = await api.post(`/coa-maker/jobs/${draft.id}/start`);
      if (out.fire?.status === 'fired') toast.success('Claude is making the COAs — this page shows how far it has got.');
      else if (out.fire?.status === 'turn') toast.success('Queued — it starts as soon as the job before it is done.');
      else toast.error(out.fire?.error || 'Queued, but Claude did not start.');
      await load();
    } catch (e) { toast.error(e.message); } finally { setStarting(false); }
  };

  if (error && !data) {
    return (
      <div className="mb-4 flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-800">
        <AlertTriangle size={16} className="shrink-0" /> COA maker: {error}
      </div>
    );
  }
  if (!data) return null;
  const jobs = data.jobs.filter(j => j.status !== 'uploading');
  return (
    <section className="mb-5 rounded-2xl border border-brand-100 bg-brand-50/40 p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Sparkles size={16} className="text-brand-600" />
        <h2 className="text-sm font-bold text-slate-800">Make COAs from invoices</h2>
        <span className="text-xs text-slate-500">Add the Tally sales-invoice PDFs, press Make COAs. Claude makes one COA per invoice line, files them in Drive, and CI Plant mails the finance team when they are ready.</span>
        {data.is_admin && (
          <Button size="sm" variant="secondary" className="ml-auto" onClick={() => setSettings(true)} title="Link the COA maker to Claude">
            <Settings2 size={13} /> {data.linked ? 'Settings' : 'Link to Claude'}
          </Button>
        )}
      </div>
      {!data.linked && (
        <div className="mb-3 flex items-center gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800">
          <AlertTriangle size={13} /> Not linked to Claude yet{data.is_admin ? ' — press Link to Claude.' : ' — ask an admin. Invoices can be added; they wait until it is linked.'}
        </div>
      )}

      <div
        onDragOver={e => { e.preventDefault(); setDrag(true); }}
        onDragLeave={() => setDrag(false)}
        onDrop={e => { e.preventDefault(); setDrag(false); addFiles(e.dataTransfer.files); }}
        className={`rounded-xl border-2 border-dashed p-3 transition ${drag ? 'border-brand-400 bg-brand-50' : 'border-slate-200 bg-white'}`}>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" onClick={() => input.current?.click()} disabled={uploading > 0}>
            <FilePlus2 size={14} /> Add invoice PDFs
          </Button>
          <input ref={input} type="file" accept="application/pdf,.pdf" multiple className="hidden"
            onChange={e => { const f = [...e.target.files]; e.target.value = ''; addFiles(f); }} />
          <span className="text-xs text-slate-400">or drop them here · up to {data.max_invoices} per job</span>
          {uploading > 0 && <span className="inline-flex items-center gap-1 text-xs font-semibold text-brand-700"><Loader2 size={12} className="animate-spin" /> Uploading {uploading}…</span>}
          <Button className="ml-auto" onClick={start} disabled={!draft?.invoices.length || uploading > 0 || starting}>
            <Sparkles size={14} /> {starting ? 'Starting…' : `Make COAs${draft?.invoices.length ? ` (${draft.invoices.length})` : ''}`}
          </Button>
        </div>
        {draft?.invoices.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {draft.invoices.map(inv => (
              <span key={inv.id} className="inline-flex items-center gap-1.5 rounded-lg bg-slate-100 py-1 pl-2 pr-1 text-xs text-slate-700">
                <FileText size={12} className="text-slate-400" />{inv.file_name}<span className="text-slate-400">{kb(inv.size_bytes)}</span>
                <button type="button" onClick={() => remove(inv)} className="rounded p-0.5 text-slate-400 hover:bg-slate-200 hover:text-red-600" title="Take this invoice off">
                  <Trash2 size={12} />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {jobs.length > 0 && (
        <div className="mt-3 space-y-2">
          {jobs.slice(0, 8).map(j => <JobCard key={j.id} job={j} me={data.me} isAdmin={data.is_admin} onChange={reload} onFiled={onFiled} />)}
        </div>
      )}
      {(data.filed_count > 0 || filed) && (
        <div className="mt-3">
          <button type="button" className="inline-flex items-center gap-1 text-xs font-semibold text-brand-600 hover:underline"
            onClick={() => (filed ? setFiled(null) : loadFiled())}>
            <Archive size={12} /> {filed ? 'Hide filed jobs' : `Filed jobs (${data.filed_count})`}
          </button>
          {filed && (
            <div className="mt-2 space-y-2">
              {filed.length === 0 && <div className="text-xs text-slate-400">No filed jobs.</div>}
              {filed.map(j => <JobCard key={j.id} job={j} me={data.me} isAdmin={data.is_admin} onChange={reload} />)}
            </div>
          )}
        </div>
      )}
      <SettingsModal open={settings} onClose={() => setSettings(false)} onSaved={load} />
    </section>
  );
}
