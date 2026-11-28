// Compliance › Connectors — the GST portal link (design docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md "Screens", plan
// Task 3), in place of the GSP's card. It shows the book's mode and what it does, and lets an admin change it: sandbox and live greyed,
// with why, while the provider is not ready; live behind a dialog that says what live does and asks for the book's own phrase, typed
// exactly. Then the provider and the NAMES of its variables (set or not, never a value); the book's GSTIN and its three logins in this
// mode — the GST portal's session by OTP, the IRP's and the e-way bill system's API user by username and password — with their state,
// expiry and who connected them; Connect and Disconnect; the logins kept from other modes; and the request log, a page at a time, newest
// first, each row TEST unless live.
//
//   GET   /general-accounting/books/:bookId/gst-link                  the link (ConnectorsTab asks for it and hands it in as `link`)
//   PUT   …/gst-link/mode                  { mode, confirm }          an admin's; live with the phrase
//   POST  …/gst-link/otp                   { username, idempotency_key }          the GST portal's OTP, to the authorised signatory
//   POST  …/gst-link/otp/verify            { username, otp, idempotency_key }     log in with it
//   POST  …/gst-link/logins                { system, username, password, idempotency_key }   the IRP's or the e-way bill system's API user
//   POST  …/gst-link/logins/:id/disconnect
//   GET   …/gst-link/requests?page=        the request log
//
// Who may: what the server says (`view.can`: connect and disconnect with compliance, an admin disconnects any login, the mode is the
// admin's). Secrets: the password and the OTP live in their dialog's state alone, are cleared as they are sent, go in the body of their one
// request, and are never drawn, kept, logged or put in a URL; the server never answers one. Keys: one per action (parts.jsx useLinkKey),
// made when its dialog opens and renewed once the action has its answer. Every refusal is said in the dialog (parts.jsx useLinkCall,
// LinkProblem); api.js leaves GA_LINK_BUSY and GA_GSP_REFUSED to these dialogs and GstLinkBar.jsx (HANDLED_BY), and toasts the rest too.
// The dialogs follow GstTab's ImsModal: the shared Modal, Quit (Esc), the action on Ctrl+A.
import { useState } from 'react';
import { PlugZap } from 'lucide-react';
import { api, fmt } from '../../../api.js';
import { Button, ConfirmDialog, DataTable, Field, Input, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import useReport from '../useReport.js';
import useNoAnswer from '../useNoAnswer.js';
import { LoadNotice } from '../ReportParts.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import {
  GA_LINK_MODE_TONES, GA_LOGIN_STATES, GA_LOGIN_TONES, GA_REQUEST_STATUSES, GA_REQUEST_TONES, gaIsSixDigits, gaLinkLabel, gaLinkTone, gaLiveConfirmed,
  gaLooksUsername, gaOtpStepAfter, gaShowsTest,
} from '../../../lib/general-accounting/gstLink.js';
import { LinkChip, LinkProblem, Note, TestBadge, useCompliance, useLinkCall, useLinkKey } from './parts.jsx';

const Label = ({ children }) => <span className="font-semibold text-slate-500">{children}</span>;

export default function GstLinkPanel({ link, connector }) {
  const { book, version, bump } = useCompliance();
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const view = link?.data ?? null;
  const base = `/general-accounting/books/${book.id}/gst-link`;
  const [page, setPage] = useState(1);
  const log = useReport(view ? `/general-accounting/books/${book.id}/gst-link/requests?page=${page}` : null, version);
  const [switching, setSwitching] = useState(null);     // a mode other than live, waiting for its confirmation
  const [goingLive, setGoingLive] = useState(false);
  const [connecting, setConnecting] = useState(null);   // the system whose login is being connected ({ system, label, connects_by })
  const [dropping, setDropping] = useState(null);       // the login to disconnect
  const refused = e => { noAnswer(e); throw e; };       // a ConfirmDialog stays open on a refusal, which api.js has toasted

  return (
    <section className="space-y-4 rounded-2xl border border-[#1D1D1F]/[0.07] bg-white/70 p-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          <PlugZap size={16} className="text-slate-400" />
          <h4 className="font-semibold">{connector?.label ?? 'GST Suvidha Provider (GSP)'} — the GST portal link</h4>
        </div>
        {view && (
          <span className="flex items-center gap-1.5">
            <LinkChip tone={gaLinkTone(GA_LINK_MODE_TONES, view.mode)}>{view.mode_label}</LinkChip>
            {view.test && <TestBadge />}
          </span>
        )}
      </header>
      {connector?.does && <p className="text-sm text-slate-700">{connector.does}</p>}
      {book.scoped ? (
        <Note tone="quiet">The GST link is the whole book's, so a login limited to some departments does not see it.</Note>
      ) : <LoadNotice failed={link?.failed} shown={Boolean(view)} what="the GST link" onRetry={link?.reload} />}

      {view && (
        <>
          {/* The mode */}
          <div className="space-y-2">
            <p className="flex flex-wrap items-center gap-1.5 text-sm">
              <Label>Mode:</Label> <span className="font-semibold">{view.mode_label}</span>{view.test && <TestBadge />}
              <span className="text-slate-700">— {view.mode_does}</span>
            </p>
            {view.mode_set_by && <p className="text-xs text-slate-500">Set by {view.mode_set_by}{view.mode_set_at ? ` on ${fmt.dt(view.mode_set_at)}` : ''}.</p>}
            <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
              {view.modes.map(m => (
                <button key={m.mode} type="button" disabled={!view.can.mode || !m.offered || m.mode === view.mode}
                  onClick={() => (m.mode === 'live' ? setGoingLive(true) : setSwitching(m))}
                  className={`rounded-xl border px-3 py-2 text-left text-xs transition disabled:cursor-default
                    ${m.mode === view.mode ? 'border-[#0A84FF] bg-[#0A84FF]/[0.06] ring-2 ring-[#0A84FF]/20' : 'border-[#1D1D1F]/[0.08] bg-white/60'}
                    ${view.can.mode && m.offered && m.mode !== view.mode ? 'hover:border-[#0A84FF]/50 hover:bg-white' : ''} ${m.offered ? '' : 'opacity-60'}`}>
                  <span className="flex items-center gap-1.5 text-sm font-semibold text-[#1D1D1F]">
                    {m.label}{m.mode === view.mode && <LinkChip tone="info">Now</LinkChip>}
                  </span>
                  <span className="mt-1 block text-slate-600">{m.does}</span>
                  {!m.offered && m.why_not && <span className="mt-1 block font-medium text-amber-800">Not offered: {m.why_not}</span>}
                </button>
              ))}
            </div>
            {!view.can.mode && <p className="text-xs text-slate-500">An admin of the book changes the mode.</p>}
          </div>

          {/* The provider and its variables: names, set or not — never a value */}
          <div className="space-y-1.5 text-xs">
            <p>
              <Label>Provider: </Label>
              <span className="text-slate-700">{view.provider.label || view.provider.name || 'none named yet'}{view.provider.ready ? ' — ready' : ''}</span>
              {!view.provider.ready && view.provider.reason && <span className="text-amber-800"> — not ready for sandbox or live: {view.provider.reason}</span>}
            </p>
            <p><Label>Test mode </Label><span className="text-slate-700">needs none of it: a stand-in on this server answers, and nothing leaves the machine.</span></p>
            <div>
              <Label>Environment variables: </Label>
              {view.env.map(v => (
                <span key={v.name} className={`mr-1.5 inline-block rounded-md px-1.5 py-0.5 font-mono ${v.present ? 'bg-emerald-50 text-emerald-700' : 'bg-[#1D1D1F]/[0.05] text-slate-600'}`}>
                  {v.name}{v.present ? ' · set' : ' · not set'}
                </span>
              ))}
            </div>
          </div>

          {/* The GSTIN and its logins in this mode */}
          <div className="space-y-2">
            <p className="text-sm"><Label>GSTIN: </Label>{view.gstin ? <span className="font-mono">{view.gstin}</span> : <span className="text-slate-500">not set</span>}</p>
            {view.gstin_needed && <Note tone="warn">{view.gstin_needed}</Note>}
            {view.mode === 'off' ? (
              <Note tone="quiet">The link is off, so no login is used. {view.can.mode ? 'Choose a mode above to connect one.' : 'An admin chooses a mode above.'}</Note>
            ) : (
              <ul className="divide-y divide-[#1D1D1F]/[0.05] rounded-xl border border-[#1D1D1F]/[0.07] bg-white/60">
                {view.systems.map(s => {
                  const login = view.logins[s.system];
                  return (
                    <li key={s.system} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2 text-sm">
                      <span className="w-40 shrink-0 font-medium">{s.label}</span>
                      {login ? (
                        <>
                          <LinkChip tone={gaLinkTone(GA_LOGIN_TONES, login.state)}>{gaLinkLabel(GA_LOGIN_STATES, login.state)}</LinkChip>
                          {gaShowsTest(login) && <TestBadge />}
                          <span className="text-xs text-slate-500">
                            {login.username}
                            {login.token_expires_at ? ` · session until ${fmt.dt(login.token_expires_at)}` : ''}
                            {login.connected_by ? ` · connected by ${login.connected_by}${login.connected_at ? ` on ${fmt.dt(login.connected_at)}` : ''}` : ''}
                            {login.state === 'disconnected' && login.disconnected_by ? ` · disconnected by ${login.disconnected_by}` : ''}
                          </span>
                        </>
                      ) : <LinkChip>Not connected</LinkChip>}
                      <span className="ml-auto flex gap-2">
                        {view.can.connect && view.gstin && (
                          <Button size="sm" variant="secondary" onClick={() => setConnecting(s)}>
                            {login?.state === 'connected' ? 'Connect again' : 'Connect'}{s.connects_by === 'otp' ? ' (OTP)' : ''}
                          </Button>
                        )}
                        {view.can.disconnect && login && login.state !== 'disconnected' && (
                          <Button size="sm" variant="ghost" onClick={() => setDropping(login)}>Disconnect</Button>
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
            {view.kept.length > 0 && (
              <details className="text-xs">
                <summary className="cursor-pointer font-semibold text-slate-500">Logins kept from other modes or GSTINs ({view.kept.length})</summary>
                <ul className="mt-1.5 space-y-1">
                  {view.kept.map(l => (
                    <li key={l.id} className="flex flex-wrap items-center gap-2">
                      <span className="text-slate-700">{l.system_label} · <span className="font-mono">{l.gstin}</span> · {l.mode_label}</span>
                      {gaShowsTest(l) && <TestBadge />}
                      <LinkChip tone={gaLinkTone(GA_LOGIN_TONES, l.state)}>{gaLinkLabel(GA_LOGIN_STATES, l.state)}</LinkChip>
                      {view.can.disconnect && l.state !== 'disconnected' && <Button size="sm" variant="ghost" onClick={() => setDropping(l)}>Disconnect</Button>}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>

          <RequestLog log={log} page={page} setPage={setPage} />
        </>
      )}

      {connector && (
        <dl className="space-y-1.5 border-t border-[#1D1D1F]/[0.05] pt-3 text-xs">
          <div><dt className="inline font-semibold text-slate-500">Needs: </dt><dd className="inline text-slate-700">{connector.needs}</dd></div>
          <div><dt className="inline font-semibold text-slate-500">Without the link: </dt><dd className="inline text-slate-700">{connector.local}</dd></div>
        </dl>
      )}

      {goingLive && view && <LiveDialog view={view} base={base} onClose={() => setGoingLive(false)} onDone={bump} />}
      {connecting && view && (connecting.connects_by === 'otp'
        ? <OtpDialog view={view} base={base} onClose={() => setConnecting(null)} onDone={bump} />
        : <UserDialog target={connecting} view={view} base={base} onClose={() => setConnecting(null)} onDone={bump} />)}
      <ConfirmDialog open={Boolean(switching)} onClose={() => setSwitching(null)} confirmLabel={switching ? `Switch to ${switching.label}` : 'Switch'}
        title={switching ? `Switch the GST link to ${switching.label}?` : ''}
        message={switching ? `${switching.does}${view?.live ? ' Leaving live makes the GSP, the IRP and the e-way bill connectors not configured again: a return filed here is no longer confirmed by the integration.' : ''}` : ''}
        onConfirm={() => api.put(`${base}/mode`, { mode: switching.mode }).then(() => { toast?.success(`The GST link is now ${switching.label}`); bump(); }, refused)} />
      <ConfirmDialog open={Boolean(dropping)} onClose={() => setDropping(null)} danger confirmLabel="Disconnect"
        title={dropping ? `Disconnect the ${dropping.system_label} login?` : ''}
        message={dropping ? `The login of ${dropping.username} for ${dropping.gstin} (${dropping.mode_label}) is taken away, and what it kept is wiped. Connecting it again takes a new ${dropping.system === 'gst' ? 'OTP' : 'password'}.` : ''}
        onConfirm={() => api.post(`${base}/logins/${dropping.id}/disconnect`).then(() => { toast?.success(`${dropping.system_label} login disconnected`); bump(); }, refused)} />
    </section>
  );
}

// ── The request log ────────────────────────────────────────────────────────────────────────────────────────────────────────────

function RequestLog({ log, page, setPage }) {
  const rows = log.data?.requests ?? [];
  const columns = [
    { key: 'created_at', label: 'When', card: 'metric', render: r => <span className="whitespace-nowrap tabular-nums">{fmt.dt(r.created_at)}</span> },
    { key: 'operation_label', label: 'What', card: 'title', render: r => (
      <span>
        {r.operation_label}{r.subject ? <span className="text-slate-500"> · {r.subject}</span> : null}
        {r.error ? <span className="block text-xs text-red-700">{r.error}</span> : null}
      </span>
    ) },
    { key: 'system_label', label: 'System', card: 'subtitle' },
    { key: 'mode', label: 'Mode', render: r => <span className="inline-flex items-center gap-1.5 whitespace-nowrap">{r.mode_label}{gaShowsTest(r) && <TestBadge />}</span> },
    { key: 'status', label: 'Status', render: r => (
      <LinkChip tone={r.error_code === 'GA_NOT_KEPT' ? 'warn' : gaLinkTone(GA_REQUEST_TONES, r.status)}>
        {gaLinkLabel(GA_REQUEST_STATUSES, r.status)}{r.error_code === 'GA_NOT_KEPT' ? ' · not kept here' : ''}
      </LinkChip>
    ) },
    { key: 'reference', label: 'Reference', render: r => (r.reference ? <span className="font-mono text-xs">{r.reference}</span> : '—') },
    { key: 'made_by', label: 'By', card: 'detail' },
  ];
  return (
    <div className="space-y-2">
      <h5 className="text-xs font-semibold uppercase tracking-wider text-slate-500">Requests to the GST systems — newest first</h5>
      <LoadNotice failed={log.failed} shown={Boolean(log.data)} what="the request log" onRetry={log.reload} />
      <DataTable dense serialNumber={false} rows={rows} getRowId={r => r.id} defaultSort={{ key: 'id', dir: 'desc' }} columns={columns}
        empty={log.data ? 'Nothing has gone to the GST systems from this book yet.' : 'Loading…'} />
      {log.data && log.data.pages > 1 && (
        <div className="flex items-center justify-end gap-2 text-xs text-slate-500">
          <Button size="sm" variant="secondary" disabled={page <= 1} onClick={() => setPage(p => p - 1)}>Newer</Button>
          <span>Page {log.data.page} of {log.data.pages} · {log.data.total} requests</span>
          <Button size="sm" variant="secondary" disabled={page >= log.data.pages} onClick={() => setPage(p => p + 1)}>Older</Button>
        </div>
      )}
    </div>
  );
}

// ── Going live ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

function LiveDialog({ view, base, onClose, onDone }) {
  const toast = useToast();
  const { problem, run } = useLinkCall();
  const [typed, setTyped] = useState('');
  const live = view.modes.find(m => m.mode === 'live');
  const ok = gaLiveConfirmed(typed, view.live_confirm);
  const go = async () => {
    if (!ok) return;
    const r = await run(() => api.put(`${base}/mode`, { mode: 'live', confirm: typed.trim() }));
    if (r.ok) { toast?.success('The GST link is live'); onDone(); onClose(); }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Go live', run: go, inInputs: true }], { scope: 'GST link' });
  return (
    <Modal open onClose={onClose} title="Go live: real calls to the GST portal, the IRP and the e-way bill system"
      footer={<><Button variant="secondary" onClick={onClose}>Quit (Esc)</Button><Button variant="danger" disabled={!ok} onClick={go}>Go live (Ctrl+A)</Button></>}>
      <div className="space-y-3">
        <Note tone="warn">{live?.does}</Note>
        <p className="text-sm text-slate-700">Now: <b>{view.mode_label}</b> — {view.mode_does}</p>
        <p className="text-sm text-slate-700">
          Nothing reaches a real portal except in live. To go live, type{' '}
          <span className="rounded bg-[#1D1D1F]/[0.06] px-1.5 py-0.5 font-mono font-semibold">{view.live_confirm}</span> exactly.
        </p>
        <Field label="The phrase" hint={problem?.field === 'confirm' ? problem.text : null}>
          <Input value={typed} onChange={e => setTyped(e.target.value)} autoComplete="off" spellCheck={false} className="font-mono" />
        </Field>
        <LinkProblem problem={problem} />
      </div>
    </Modal>
  );
}

// ── Connecting the GST portal: by OTP ──────────────────────────────────────────────────────────────────────────────────────────

function OtpDialog({ view, base, onClose, onDone }) {
  const toast = useToast();
  const { problem, run } = useLinkCall();
  const askKey = useLinkKey('gst-otp');
  const verifyKey = useLinkKey('gst-login');
  const [username, setUsername] = useState(view.logins.gst?.username ?? '');
  const [otp, setOtp] = useState('');
  const [asked, setAsked] = useState(null);       // the OTP's answer: { to, valid_minutes, test_otp }
  const [waiting, setWaiting] = useState(false);  // still on its way: the same press again, in a moment
  const ask = async () => {
    const r = await run(key => api.post(`${base}/otp`, { username: username.trim(), idempotency_key: key }), askKey);
    setWaiting(!r.ok && r.problem.code === 'GA_LINK_BUSY');
    if (r.ok) setAsked(r.out);
  };
  const login = async () => {
    const code = otp.trim();
    setOtp('');
    const r = await run(key => api.post(`${base}/otp/verify`, { username: username.trim(), otp: code, idempotency_key: key }), verifyKey);
    if (r.ok) {
      toast?.success(`GST portal connected for ${view.gstin}${gaShowsTest(r.out.login) ? ' — TEST' : ''}`);
      onDone();
      onClose();
      return;
    }
    setWaiting(r.problem.code === 'GA_LINK_BUSY');
    if (r.problem.code === 'GA_GSP_REFUSED' && gaOtpStepAfter(r.problem.gspCode) === 'ask') setAsked(null);
  };
  const step = asked ? 'otp' : 'ask';
  const primary = step === 'ask'
    ? { label: 'Ask for OTP', run: ask, ok: gaLooksUsername(username) }
    : { label: 'Log in', run: login, ok: gaIsSixDigits(otp) };
  useGaHotkeys([{ key: 'Ctrl+A', label: primary.label, run: () => (primary.ok ? primary.run() : undefined), inInputs: true }], { scope: 'GST link' });
  return (
    <Modal open onClose={onClose} title={`Connect the GST portal · ${view.gstin}`}
      footer={<><Button variant="secondary" onClick={onClose}>Quit (Esc)</Button><Button disabled={!primary.ok} onClick={primary.run}>{primary.label} (Ctrl+A)</Button></>}>
      <div className="space-y-3">
        <Note>The OTP goes to the authorised signatory's registered mobile and e-mail: their OTP is the control. General Accounting keeps the
          session the portal gives, never the OTP.</Note>
        {view.test && <p className="flex flex-wrap items-center gap-1.5 text-xs text-amber-900"><TestBadge /> {view.mode_label}: {view.mode_does}</p>}
        <Field label="Username on the GST portal" hint={problem?.field === 'username' ? problem.text : 'The username the taxpayer logs in to the GST portal with.'}>
          <Input value={username} onChange={e => setUsername(e.target.value)} autoComplete="off" spellCheck={false} disabled={step === 'otp'} />
        </Field>
        {step === 'otp' && (
          <>
            <p className="text-sm text-slate-700">
              An OTP was sent to {asked.to || "the authorised signatory's registered mobile"}{asked.valid_minutes ? `; it lasts ${asked.valid_minutes} minutes` : ''}.
            </p>
            {asked.test_otp && (
              <p className="flex flex-wrap items-center gap-2 text-sm">
                <TestBadge /> The stand-in's OTP: <span className="font-mono font-semibold tracking-widest">{asked.test_otp}</span>
              </p>
            )}
            <Field label="The six-digit OTP" hint={problem?.field === 'otp' ? problem.text : null}>
              <Input value={otp} onChange={e => setOtp(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))} inputMode="numeric" maxLength={6}
                autoComplete="off" spellCheck={false} className="w-40 font-mono tracking-widest" />
            </Field>
            <Button size="sm" variant="ghost" onClick={() => setAsked(null)}>Ask for a new OTP</Button>
          </>
        )}
        <LinkProblem problem={problem} />
        {waiting && <p className="text-xs text-slate-500">It is still on its way: press {primary.label} again in a moment. The same request is answered, never sent twice.</p>}
      </div>
    </Modal>
  );
}

// ── Connecting the IRP or the e-way bill system: the API user ──────────────────────────────────────────────────────────────────

function UserDialog({ target, view, base, onClose, onDone }) {
  const toast = useToast();
  const { problem, run } = useLinkCall();
  const system = target.system;
  const connectKey = useLinkKey(`${system}-login`);
  const [username, setUsername] = useState(view.logins[system]?.username ?? '');
  const [password, setPassword] = useState('');
  const [waiting, setWaiting] = useState(false);
  const ok = gaLooksUsername(username) && password !== '';
  const connect = async () => {
    if (!ok) return;
    const sent = password;
    setPassword('');
    const r = await run(key => api.post(`${base}/logins`, { system, username: username.trim(), password: sent, idempotency_key: key }), connectKey);
    if (r.ok) {
      toast?.success(`${target.label} connected for ${view.gstin}${gaShowsTest(r.out.login) ? ' — TEST' : ''}`);
      onDone();
      onClose();
      return;
    }
    setWaiting(r.problem.code === 'GA_LINK_BUSY');
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Connect', run: connect, inInputs: true }], { scope: 'GST link' });
  return (
    <Modal open onClose={onClose} title={`Connect the ${target.label} · ${view.gstin}`}
      footer={<><Button variant="secondary" onClick={onClose}>Quit (Esc)</Button><Button disabled={!ok} onClick={connect}>Connect (Ctrl+A)</Button></>}>
      <div className="space-y-3">
        <Note>The API user is the username and password the taxpayer makes for the GSP on the {system === 'irp' ? 'e-invoice portal' : 'e-way bill portal'}.{' '}
          {view.mode === 'test' ? 'In test mode the password is not kept at all: the stand-in only asks that it be 8 characters or more.'
            : "General Accounting keeps the password sealed on the server (GA_GSP_TOKEN_KEY) and never shows it again."}</Note>
        {view.test && <p className="flex flex-wrap items-center gap-1.5 text-xs text-amber-900"><TestBadge /> {view.mode_label}: {view.mode_does}</p>}
        <Field label="API username" hint={problem?.field === 'username' ? problem.text : null}>
          <Input value={username} onChange={e => setUsername(e.target.value)} autoComplete="off" spellCheck={false} />
        </Field>
        <Field label="API password" hint={problem?.field === 'password' ? problem.text : 'Typed here for this one request, and cleared as it is sent.'}>
          <Input type="password" autoComplete="off" value={password} onChange={e => setPassword(e.target.value)} spellCheck={false} />
        </Field>
        <LinkProblem problem={problem} />
        {waiting && <p className="text-xs text-slate-500">It is still on its way: type the password again and press Connect in a moment. The same request is answered, never sent twice.</p>}
      </div>
    </Modal>
  );
}
