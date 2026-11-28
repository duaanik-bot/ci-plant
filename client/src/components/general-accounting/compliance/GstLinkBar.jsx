// Compliance › GST returns — the GST portal link on the returns (design docs/superpowers/specs/2026-11-21-ga-gst-portal-link-design.md
// "Screens", plan Task 3). GstTab.jsx's download/upload workflow stays as it is; these add the link's own buttons beside it, and none
// while the link is off (a quiet line points to Compliance › Connectors).
//
//   ReturnLinkBar    GSTR-1 and GSTR-3B for the month shown: the mode (TEST in test and sandbox); the last send (its reference, when,
//                    who, what it carried) and its status as last seen; the books changed since it, as a warning; the filing. Send to
//                    portal (an unchanged return is answered plainly), Check status, File with OTP (FileDialog), and GSTR-3B's Check
//                    liability. A filing the GST system made in live and General Accounting could not keep offers Record the filing.
//                    While the last send is current (the books unchanged since), the send reads Send again (whole return), after a
//                    confirmation — the portal may no longer hold what was sent (a restarted stand-in, a hand edit there); GSTR-3B's says
//                    a save on the portal undoes a set-off. In test mode, while GSTR-3B's liability is pending, Mark set off (test) does
//                    what the portal's set-off would on the stand-in, so a test return with tax payable can be filed.
//   FileDialog       the authorised signatory's PAN (typed for each filing, never kept), Ask for the EVC OTP, the six digits (in test mode
//                    the stand-in's shown, TEST), File. The refusals it answers itself: the books changed since the send (what changed,
//                    and File what was sent: the same key, file_as_sent), GSTR-3B's set-off still pending (the amount, and Check again),
//                    a filing made and not kept (Record the filing: the same key again), still on its way (Ask again: the same key). The
//                    result: in test and sandbox "Test filing — nothing filed" with the TEST badge, never a green filed; in live the ARN.
//   Gstr2bLinkBar    GSTR-2B for the month: Pull from portal (a test or sandbox pull is kept apart, Gstr2bTestPulls); IMS for the
//                    month's days: Pull (shown here, each document opening the IMS action already on the page) and Send actions (in
//                    test mode the answer says nothing was marked sent).
//   Gstr2bTestPulls  the 2B data's `test` block under a TEST heading: the test pulls and the newest one's match — never the match.
//
//   GET   /general-accounting/books/:bookId/gst-link/gstr1/:period (gstr3b)   a return's link state (no provider call)
//   POST  …/gstr1/:period/send { idempotency_key } · /status · /evc-otp { pan, idempotency_key } · /file { evc_otp, idempotency_key, file_as_sent }
//   POST  …/gstr3b/:period/… the same, and /liability, and /test-set-off (test mode only)
//   GET   /general-accounting/books/:bookId/gst-link                           the link, for its mode on GSTR-2B and IMS
//   POST  …/gstr2b/:period/pull { idempotency_key } · …/ims/pull { from, to } · …/ims/push { idempotency_key }
//
// Who may: viewing for anyone with view; sending, the status, filing, the liability, pulling and pushing with compliance (gaCan on the
// book's roles: the page's `can`). Keys: one per action (parts.jsx useLinkKey), made when the bar or the dialog opens — a bar is mounted
// afresh for each month — the same on every retry, renewed once the action has its answer. The secrets (the EVC OTP; the PAN, which is no
// secret but is never kept) live in the dialog's state alone, the OTP cleared as it is sent. A read here waits for the return's own read
// (one read at a time: production's pool has one client), and a login limited to some departments is never asked (the link refuses
// one). api.js leaves GA_GST_CHANGED, GA_GST_SETOFF_PENDING, GA_NOT_KEPT, GA_LINK_BUSY and GA_GSP_REFUSED to this file and GstLinkPanel.jsx
// (HANDLED_BY): each is said here, beside the action, as every other refusal is (parts.jsx useLinkCall, LinkProblem).
import { useState } from 'react';
import { api, fmt } from '../../../api.js';
import { Button, ConfirmDialog, DataTable, Field, Input } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import useReport from '../useReport.js';
import { LoadNotice } from '../ReportParts.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { GA_IMS, GA_MATCH_LABELS } from '../../../lib/general-accounting/compliance.js';
import {
  GA_IMS_PORTAL_ACTIONS, GA_LINK_MODE_TONES, gaChangesText, gaFilingShown, gaIsSixDigits, gaLinkDays, gaLinkLabel, gaLinkMonth, gaLinkTone, gaLooksPan,
  gaOtpStepAfter, gaSentCountsText, gaShowsTest,
} from '../../../lib/general-accounting/gstLink.js';
import { LinkChip, LinkProblem, Money, Note, ProblemList, TestBadge, useCompliance, useLinkCall, useLinkKey } from './parts.jsx';

const SCOPED = "The GST link is the whole book's, so a login limited to some departments does not see it.";

// The link's mode on a bar: its word, and TEST in test and sandbox.
function ModeChip({ view }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">GST link</span>
      <LinkChip tone={gaLinkTone(GA_LINK_MODE_TONES, view.mode)}>{view.mode_label}</LinkChip>
      {gaShowsTest(view) && <TestBadge />}
    </span>
  );
}

// The link off: no link buttons, only where it is switched on.
function LinkOff() {
  const { openTab } = useCompliance();
  return (
    <Note tone="quiet">
      The GST link is off. Nothing is fetched from the portal or sent to it from here: an admin switches the link on in{' '}
      {openTab ? <button type="button" className="font-semibold text-brand-600 hover:underline" onClick={() => openTab('connectors')}>Compliance › Connectors</button>
        : 'Compliance › Connectors'}.
    </Note>
  );
}

// "Still on its way": the same press again, in a moment, is answered by the first — never sent twice.
const StillOnItsWay = ({ press }) => (
  <p className="text-xs text-slate-500">It is still on its way: press {press} again in a moment. The same request is answered, never sent twice.</p>
);

// A filing as it reads (gstLink.js gaFilingShown): green with its ARN only when it is live; otherwise the server's TEST words, badged.
function FilingLine({ filing }) {
  const shown = gaFilingShown(filing);
  if (!shown) return null;
  const who = `${filing.by ? `, by ${filing.by}` : ''}${filing.filed_at ? ` on ${fmt.dt(filing.filed_at)}` : ''}`;
  return shown.real ? (
    <p className="rounded-xl bg-emerald-50 px-3 py-2 text-sm font-semibold text-emerald-800">{shown.text}{who ? <span className="font-normal">{who}.</span> : null}</p>
  ) : (
    <p className="flex flex-wrap items-center gap-1.5 rounded-xl bg-amber-50/80 px-3 py-2 text-sm text-amber-900">
      {shown.test && <TestBadge />}
      <span className="font-semibold">{shown.text}</span>
      <span>{shown.test && shown.arn ? `— test ARN ${shown.arn}` : ''}{who}.</span>
    </p>
  );
}

// GSTR-3B's liability on the portal, in words.
function LiabilityText({ l }) {
  if (!l) return null;
  if (l.saved === false) return <span>Nothing is saved on the portal for this month yet.</span>;
  if (l.pending) {
    return (
      <span>The portal shows {l.payable_paise == null ? 'tax payable' : <><Money paise={l.payable_paise} /> of tax payable</>} that is not set off yet: set off the
        liability and pay the tax on the GST portal, then file here.</span>
    );
  }
  if (l.set_off) return <span>The liability is set off on the portal: GSTR-3B can be filed.</span>;
  return <span>Nothing is payable on the portal for this month.</span>;
}

// ── GSTR-1 and GSTR-3B ─────────────────────────────────────────────────────────────────────────────────────────────────────────

// The bar for the month shown (a quarter: a month at a time). `ready`: the return's own read has come, so this one may go.
export function ReturnLinkBar({ form, period, ready }) {
  const month = gaLinkMonth(period);
  return <ReturnBar key={`${form}-${period}`} form={form} month={month} ready={ready} />;
}

function ReturnBar({ form, month, ready }) {
  const { book, can, version, bump } = useCompliance();
  const base = `/general-accounting/books/${book.id}/gst-link/${form === 'GSTR1' ? 'gstr1' : 'gstr3b'}/${month}`;
  const { data: view, failed, reload } = useReport(ready && month && !book.scoped ? base : null, version);
  const { problem, run } = useLinkCall();
  const sendKey = useLinkKey(`${form}-send-${month || 'none'}`);
  const [sent, setSent] = useState(null);             // Send to portal's answer
  const [status, setStatus] = useState(null);         // Check status's answer
  const [liability, setLiability] = useState(null);   // Check liability's answer
  const [filing, setFiling] = useState(false);        // the File dialog is open
  const [again, setAgain] = useState(false);          // Send again (whole return) asks first
  const [waiting, setWaiting] = useState(false);
  const may = can('compliance');
  const label = form === 'GSTR1' ? 'GSTR-1' : 'GSTR-3B';

  if (book.scoped) return <Note tone="quiet">{SCOPED}</Note>;
  if (!month) return <Note tone="quiet">The GST link sends and files a month at a time in this build: pick a month to send or file {label}.</Note>;
  if (!view) return <LoadNotice failed={failed} shown={false} what="the GST link" onRetry={reload} />;
  if (!view.linked) return <LinkOff />;

  const filed = Boolean(view.filing) && !view.filing.not_kept;
  const current = Boolean(view.sent) && view.changed_since_send === false;
  const send = async () => {
    const r = await run(key => api.post(`${base}/send`, { idempotency_key: key }), sendKey);
    setWaiting(!r.ok && r.problem.code === 'GA_LINK_BUSY');
    if (r.ok) { setSent(r.out); reload(); }
  };
  // The last send is current, but the portal may not hold it: the whole return again, keyed as any send.
  const sendAgain = async () => {
    const r = await run(key => api.post(`${base}/send`, { idempotency_key: key, force: true }), sendKey);
    setWaiting(!r.ok && r.problem.code === 'GA_LINK_BUSY');
    if (r.ok) { setSent(r.out); reload(); }
  };
  // Test mode: what the portal's set-off would do, on the stand-in; the answer is the liability read again.
  const markSetOff = async () => {
    const r = await run(() => api.post(`${base}/test-set-off`));
    if (r.ok) { setLiability(r.out); reload(); }
  };
  const check = async () => {
    const r = await run(() => api.post(`${base}/status`));
    if (r.ok) { setStatus(r.out); reload(); }
  };
  const checkLiability = async () => {
    const r = await run(() => api.post(`${base}/liability`));
    if (r.ok) { setLiability(r.out); reload(); }
  };
  // A live filing the GST system made and General Accounting could not keep: the same key again keeps it, and the portal is not asked.
  const record = async () => {
    const r = await run(() => api.post(`${base}/file`, { idempotency_key: view.filing.retry_key }));
    if (r.ok) bump();
  };
  return (
    <div className="space-y-2 rounded-2xl border border-[#1D1D1F]/[0.07] bg-white/70 px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <ModeChip view={view} />
        {may && (
          <div className="ml-auto flex flex-wrap gap-2">
            {!filed && (current
              ? <Button size="sm" onClick={() => setAgain(true)}>Send again (whole return)</Button>
              : <Button size="sm" onClick={send}>Send to portal</Button>)}
            {view.sent && <Button size="sm" variant="secondary" onClick={check}>Check status</Button>}
            {form === 'GSTR3B' && view.sent && (
              <Button size="sm" variant="secondary" onClick={checkLiability}>Check liability</Button>
            )}
            {view.sent && !filed && <Button size="sm" variant="secondary" onClick={() => setFiling(true)}>File with OTP</Button>}
          </div>
        )}
      </div>
      {view.sent ? (
        <p className="flex flex-wrap items-center gap-1.5 text-xs text-slate-600">
          {gaShowsTest(view.sent) && <TestBadge />}
          <span>
            Last sent {fmt.dt(view.sent.at)}{view.sent.by ? ` by ${view.sent.by}` : ''} — reference <span className="font-mono">{view.sent.reference}</span>
            {view.sent.counts ? `: ${gaSentCountsText(view.sent.counts, form)}` : ''}.
          </span>
        </p>
      ) : <p className="text-xs text-slate-500">{label} for {view.period.label} has not been sent to the GST portal in this mode yet.</p>}
      {view.status && (
        <p className="flex flex-wrap items-center gap-1.5 text-xs text-slate-600">
          {gaShowsTest(view) && <TestBadge />}
          <span>Status on the portal: {view.status.status_text || view.status.status || 'not known'}{view.status.checked_at ? ` · checked ${fmt.dt(view.status.checked_at)}` : ''}.</span>
        </p>
      )}
      {view.changed_since_send && (
        <Note tone="warn">The books have changed since it was sent ({gaChangesText(view.changes, form)}). Send it again before filing, or file what was sent.</Note>
      )}
      {form === 'GSTR3B' && view.liability && (
        <p className="flex flex-wrap items-center gap-1.5 text-xs text-slate-600">
          {gaShowsTest(view) && <TestBadge />}
          <LiabilityText l={view.liability} />
          {view.liability.checked_at ? <span className="text-slate-400">checked {fmt.dt(view.liability.checked_at)}</span> : null}
        </p>
      )}
      {form === 'GSTR3B' && view.mode === 'test' && view.liability?.pending && may && (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <TestBadge />
          <Button size="sm" variant="secondary" onClick={markSetOff}>Mark set off (test)</Button>
          <span className="text-xs text-slate-500">On the real portal the liability is set off and the tax paid there; here the stand-in does it.</span>
        </span>
      )}
      {view.evc_otp_asked && !filed && (
        <p className="text-xs text-slate-500">
          An EVC OTP was asked for {fmt.dt(view.evc_otp_asked.asked_at)}{view.evc_otp_asked.valid_minutes ? ` (it lasts ${view.evc_otp_asked.valid_minutes} minutes)` : ''}.
        </p>
      )}
      {view.filing && <FilingLine filing={view.filing} />}
      {view.filing && view.filing.not_kept && may && (
        <Note tone="warn">
          The GST portal filed {label} for {view.period.label}, but General Accounting has not recorded the filing yet.{' '}
          <Button size="sm" onClick={record}>Record the filing</Button>
        </Note>
      )}
      {sent && (
        <>
          <Note tone={sent.unchanged ? 'quiet' : 'info'}>
            <span className="inline-flex flex-wrap items-center gap-1.5">
              {gaShowsTest(sent) && <TestBadge />}
              {sent.unchanged ? <span>{sent.message}</span> : (
                <span>
                  Sent to the GST portal: reference <span className="font-mono">{sent.request?.reference ?? sent.answer?.reference}</span>
                  {sent.counts ? ` — ${gaSentCountsText(sent.counts, form)}` : ''}
                  {sent.answer?.saved != null ? `; the portal saved ${sent.answer.saved}${sent.answer.deleted ? `, deleted ${sent.answer.deleted}` : ''}${sent.answer.not_found ? ` (${sent.answer.not_found} not found to delete)` : ''}` : ''}.
                  {sent.replayed ? ' The same send was answered before: this is its answer.' : ''}
                </span>
              )}
            </span>
          </Note>
          {sent.problems?.length > 0 && <ProblemList problems={sent.problems} />}
        </>
      )}
      {status && (
        <p className="flex flex-wrap items-center gap-1.5 text-xs text-slate-700">
          {gaShowsTest(status) && <TestBadge />}
          <span>Status of {status.status?.reference || status.sent?.reference}: {status.status?.status_text || status.status?.status || 'not known'}.</span>
        </p>
      )}
      {liability && (
        <p className="flex flex-wrap items-center gap-1.5 text-xs text-slate-700">
          {gaShowsTest(liability) && <TestBadge />}
          <LiabilityText l={liability.liability} />
        </p>
      )}
      <LinkProblem problem={problem} />
      {waiting && <StillOnItsWay press="Send to portal" />}
      {filing && <FileDialog form={form} label={label} view={view} base={base} onClose={() => setFiling(false)} onDone={bump} />}
      <ConfirmDialog open={again} onClose={() => setAgain(false)} confirmLabel="Send again (whole return)"
        title={`Send ${label} for ${view.period.label} again, whole?`}
        message={form === 'GSTR3B'
          ? 'GSTR-3B is sent again whole, though the books have not changed since it was last sent. A save on the GST portal undoes a set-off: if the liability was set off there, set it off again before filing.'
          : 'GSTR-1 is sent again whole: every document the books hold, and a deletion for each one sent before that the books no longer hold. For when the portal no longer holds what was sent (a restarted stand-in, or a hand edit there).'}
        onConfirm={sendAgain} />
    </div>
  );
}

// ── File with OTP ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

function FileDialog({ form, label, view, base, onClose, onDone }) {
  const { problem, run } = useLinkCall();
  const evcKey = useLinkKey(`${form}-evc-${view.period.key}`);
  const fileKey = useLinkKey(`${form}-file-${view.period.key}`);
  const [pan, setPan] = useState('');
  const [otp, setOtp] = useState('');
  const [asked, setAsked] = useState(null);        // the EVC OTP's answer: { to, valid_minutes, test_otp }
  const [changed, setChanged] = useState(null);    // GA_GST_CHANGED's body: what changed since the send, and that send
  const [setoff, setSetoff] = useState(null);      // GA_GST_SETOFF_PENDING's body: the amount payable, not set off
  const [notKept, setNotKept] = useState(null);    // GA_NOT_KEPT's body: filed on the portal, not recorded here
  const [waiting, setWaiting] = useState(false);   // GA_LINK_BUSY: the filing is still on its way
  const [result, setResult] = useState(null);      // the filing's answer

  const ask = async () => {
    const r = await run(key => api.post(`${base}/evc-otp`, { pan: pan.trim().toUpperCase(), idempotency_key: key }), evcKey);
    if (r.ok) setAsked(r.out);
  };
  // File with the OTP typed (cleared as it goes) — or, for a filing still on its way or not kept, the same key alone.
  const file = async ({ again = false } = {}) => {
    const code = otp.trim();
    setOtp('');
    const body = again ? {} : { evc_otp: code, ...(changed ? { file_as_sent: true } : {}) };
    const r = await run(key => api.post(`${base}/file`, { ...body, idempotency_key: key }), fileKey);
    if (r.ok) {
      setResult(r.out);
      setChanged(null);
      setSetoff(null);
      setNotKept(null);
      setWaiting(false);
      onDone();
      return;
    }
    const p = r.problem;
    setWaiting(p.code === 'GA_LINK_BUSY');
    setNotKept(p.code === 'GA_NOT_KEPT' ? p.data : null);
    if (p.code === 'GA_GST_CHANGED') setChanged(p.data);
    if (p.code === 'GA_GST_SETOFF_PENDING') setSetoff(p.data);
    if (p.code === 'GA_GSP_REFUSED' && gaOtpStepAfter(p.gspCode) === 'ask') setAsked(null);
  };
  // Set-off pending: ask the portal again; once it is set off the same filing goes, with the OTP typed again.
  const checkAgain = async () => {
    const r = await run(() => api.post(`${base}/liability`));
    if (r.ok) setSetoff(r.out.liability?.pending ? { ...setoff, payable_paise: r.out.liability.payable_paise, cleared: false } : { cleared: true });
  };

  const step = result ? 'done' : asked ? 'otp' : 'pan';
  const primary = step === 'pan' ? { label: 'Ask for the EVC OTP', run: ask, ok: gaLooksPan(pan) }
    : step === 'otp' && notKept ? { label: 'Record the filing', run: () => file({ again: true }), ok: true }
      : step === 'otp' && waiting ? { label: 'Ask again', run: () => file({ again: true }), ok: true }
        : step === 'otp' ? { label: changed ? 'File what was sent' : `File ${label}`, run: () => file(), ok: gaIsSixDigits(otp) }
          : null;
  useGaHotkeys([{ key: 'Ctrl+A', label: primary?.label ?? 'Close', run: () => (primary ? (primary.ok ? primary.run() : undefined) : onClose()), inInputs: true }],
    { scope: 'GST link filing' });
  return (
    <Modal open onClose={onClose} title={`File ${label} for ${view.period.label} with the EVC OTP`}
      footer={(
        <>
          <Button variant="secondary" onClick={onClose}>{result ? 'Close (Esc)' : 'Quit (Esc)'}</Button>
          {primary && <Button disabled={!primary.ok} onClick={primary.run}>{primary.label} (Ctrl+A)</Button>}
        </>
      )}>
      <div className="space-y-3">
        <p className="flex flex-wrap items-center gap-1.5 text-sm text-slate-700">
          {gaShowsTest(view) && <TestBadge />}
          <span>
            What is filed: {label} as it was last sent{view.sent ? ` ${fmt.dt(view.sent.at)}` : ''} — reference <span className="font-mono">{view.sent?.reference}</span>.
          </span>
        </p>
        {gaShowsTest(view) && <Note>{view.mode_label}: a test filing files nothing, and the period's compliance item stays as it is.</Note>}
        {view.changed_since_send && !changed && (
          <Note tone="warn">The books have changed since it was sent ({gaChangesText(view.changes, form)}).</Note>
        )}
        {step !== 'done' && (
          <Field label="PAN of the authorised signatory"
            hint={problem?.field === 'pan' ? problem.text : 'Typed for each filing: General Accounting keeps none. The EVC OTP goes to this signatory.'}>
            <Input value={pan} onChange={e => setPan(e.target.value.toUpperCase().slice(0, 10))} autoComplete="off" spellCheck={false} maxLength={10}
              disabled={Boolean(asked)} className="w-48 font-mono uppercase" />
          </Field>
        )}
        {step === 'otp' && (
          <>
            <p className="text-sm text-slate-700">
              The EVC OTP was sent to {asked.to || "the authorised signatory's registered mobile"}{asked.valid_minutes ? `; it lasts ${asked.valid_minutes} minutes` : ''}.
            </p>
            {asked.test_otp && (
              <p className="flex flex-wrap items-center gap-2 text-sm">
                <TestBadge /> The stand-in's EVC OTP: <span className="font-mono font-semibold tracking-widest">{asked.test_otp}</span>
              </p>
            )}
            {!notKept && !waiting && (
              <Field label="The six-digit EVC OTP" hint={problem?.field === 'evc_otp' ? problem.text : null}>
                <Input value={otp} onChange={e => setOtp(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))} inputMode="numeric" maxLength={6}
                  autoComplete="off" spellCheck={false} className="w-40 font-mono tracking-widest" />
              </Field>
            )}
            {!notKept && <Button size="sm" variant="ghost" onClick={() => setAsked(null)}>Ask for a new EVC OTP</Button>}
          </>
        )}
        <LinkProblem problem={problem} />
        {changed && (
          <Note tone="warn">
            What changed since the send: {gaChangesText(changed.changes, form)}. To file what was sent, type the EVC OTP again and press File what
            was sent; to file the books as they are now, Quit and Send to portal first.
          </Note>
        )}
        {setoff && setoff.cleared && <Note>The portal shows the liability set off now: type the EVC OTP again and press File {label}.</Note>}
        {setoff && !setoff.cleared && (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-3 py-2 text-sm text-amber-900">
            <span>Tax payable on the portal, not set off yet: {setoff.payable_paise == null ? 'the amount is not known' : <Money paise={setoff.payable_paise} />}.</span>
            <Button size="sm" variant="secondary" onClick={checkAgain}>Check again</Button>
          </div>
        )}
        {notKept && (
          <Note tone="warn">
            The GST portal filed it, but General Accounting could not record the filing{notKept.cause ? ` (${notKept.cause})` : ''}. Record the filing: the same
            request goes again, and the portal is not asked again.
          </Note>
        )}
        {waiting && <StillOnItsWay press="Ask again" />}
        {result && (
          <div className="space-y-2">
            <FilingLine filing={result} />
            {result.filed_as_sent && (
              <p className="text-xs text-slate-600">Filed as it was sent: the books' changes since ({gaChangesText(result.changes, form)}) are not in it.</p>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

// ── GSTR-2B and IMS ────────────────────────────────────────────────────────────────────────────────────────────────────────────

// The bar for the month shown. `onRecordIms(document)` opens the page's own IMS action for a pulled document.
export function Gstr2bLinkBar({ period, ready, onRecordIms }) {
  const month = gaLinkMonth(period);
  return <Gstr2bBar key={period} month={month} ready={ready} onRecordIms={onRecordIms} />;
}

function Gstr2bBar({ month, ready, onRecordIms }) {
  const { book, can, version, bump } = useCompliance();
  const base = `/general-accounting/books/${book.id}/gst-link`;
  const { data: link, failed, reload } = useReport(ready && month && !book.scoped ? base : null, version);
  const { problem, run } = useLinkCall();
  const pullKey = useLinkKey(`gstr2b-pull-${month || 'none'}`);
  const pushKey = useLinkKey('ims-push');
  const [pulled, setPulled] = useState(null);   // Pull from portal's answer
  const [ims, setIms] = useState(null);         // Pull IMS's answer
  const [pushed, setPushed] = useState(null);   // Send actions' answer
  const [waiting, setWaiting] = useState(null); // the action still on its way: 'pull' or 'push'
  const [keep, setKeep] = useState(null);       // the action the GST system answered and General Accounting could not keep: 'pull' or 'push'
  const days = gaLinkDays(month);
  const may = can('compliance');

  if (book.scoped) return <Note tone="quiet">{SCOPED}</Note>;
  if (!month) return null;
  if (!link) return <LoadNotice failed={failed} shown={false} what="the GST link" onRetry={reload} />;
  if (link.mode === 'off') return <LinkOff />;

  const after = (what, r) => {
    setWaiting(!r.ok && r.problem.code === 'GA_LINK_BUSY' ? what : null);
    setKeep(!r.ok && r.problem.code === 'GA_NOT_KEPT' ? what : null);
  };
  const pull = async () => {
    const r = await run(key => api.post(`${base}/gstr2b/${month}/pull`, { idempotency_key: key }), pullKey);
    after('pull', r);
    if (r.ok) { setPulled(r.out); bump(); }
  };
  const pullIms = async () => {
    const r = await run(() => api.post(`${base}/ims/pull`, { from: days.from, to: days.to }));
    if (r.ok) setIms(r.out);
  };
  const push = async () => {
    const r = await run(key => api.post(`${base}/ims/push`, { idempotency_key: key }), pushKey);
    after('push', r);
    if (r.ok) { setPushed(r.out); bump(); }
  };
  return (
    <div className="space-y-2 rounded-2xl border border-[#1D1D1F]/[0.07] bg-white/70 px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <ModeChip view={link} />
        {may && (
          <div className="ml-auto flex flex-wrap gap-2">
            <Button size="sm" onClick={pull}>Pull from portal</Button>
            <Button size="sm" variant="secondary" onClick={pullIms}>Pull IMS · {days.from} to {days.to}</Button>
            <Button size="sm" variant="secondary" onClick={push}>Send actions</Button>
          </div>
        )}
      </div>
      <p className="text-xs text-slate-500">
        Pull from portal brings GSTR-2B for the month in{gaShowsTest(link) ? ': in this mode as a test import, kept apart below, marked TEST, and never in the match' : ' as the month\'s GSTR-2B'}.
        Send actions sends the IMS actions recorded here and not sent yet{gaShowsTest(link) ? '; a test send marks none of them sent' : ''}.
      </p>
      {pulled && (
        <div className="space-y-1">
          <p className="flex flex-wrap items-center gap-1.5 text-xs text-slate-700">
            {gaShowsTest(pulled) && <TestBadge />}
            <span>
              Pulled GSTR-2B for {pulled.period?.label}: {pulled.import ? `${pulled.import.line_count} documents` : 'nothing brought in'}
              {pulled.import && pulled.import.origin === 'portal_test' ? `, kept as a test import (${pulled.import.file_name}) — shown apart below, never in the match` : ''}
              {pulled.import && pulled.import.origin === 'portal' ? ` brought in as the month's GSTR-2B${pulled.superseded?.length ? `, in place of ${pulled.superseded.length} earlier import${pulled.superseded.length === 1 ? '' : 's'}` : ''}` : ''}.
              {pulled.replayed ? ' The same pull was answered before: this is its answer.' : ''}
            </span>
          </p>
          {pulled.differences?.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-5 text-xs text-slate-600">
              {pulled.differences.map(d => <li key={`${d.kind}-${d.supplier_gstin}-${d.doc_no}`}>{d.doc_no} of <span className="font-mono">{d.supplier_gstin}</span>: {d.why}</li>)}
            </ul>
          )}
          {[...(pulled.problems ?? []), ...(pulled.warnings ?? [])].length > 0 && (
            <Note tone="warn"><ul className="list-disc space-y-0.5 pl-4">{[...(pulled.problems ?? []), ...(pulled.warnings ?? [])].map((w, i) => <li key={`${i}-${w}`}>{w}</li>)}</ul></Note>
          )}
        </div>
      )}
      {pushed && (
        <p className="flex flex-wrap items-center gap-1.5 text-xs text-slate-700">
          {gaShowsTest(pushed) && <TestBadge />}
          <span>{pushed.message}</span>
        </p>
      )}
      {ims && <ImsPulled ims={ims} may={may} onRecordIms={onRecordIms} onClose={() => setIms(null)} />}
      <LinkProblem problem={problem}>
        {keep === 'pull' && <Button size="sm" onClick={pull}>Bring it in</Button>}
        {keep === 'push' && <Button size="sm" onClick={push}>Mark them sent</Button>}
      </LinkProblem>
      {waiting && <StillOnItsWay press={waiting === 'pull' ? 'Pull from portal' : 'Send actions'} />}
    </div>
  );
}

// IMS's inward documents as pulled: with what General Accounting recorded of each, and the action to record one.
function ImsPulled({ ims, may, onRecordIms, onClose }) {
  const rows = (ims.documents ?? []).map((d, i) => ({ ...d, _id: i }));
  const recorded = d => (d.recorded
    ? `${GA_IMS[d.recorded.action] ?? d.recorded.action}${d.recorded.waiting ? ' · waiting to be sent' : d.recorded.pushed_at ? ` · sent ${fmt.dt(d.recorded.pushed_at)}` : ''}` : '—');
  const columns = [
    { key: 'supplier_gstin', label: 'Supplier', card: 'title', render: d => <span>{d.supplier_name || ''} <span className="font-mono text-xs text-slate-500">{d.supplier_gstin}</span></span> },
    { key: 'doc_no', label: 'Document', render: d => <span className="whitespace-nowrap">{String(d.doc_type || '').replace('_', ' ')} {d.doc_no}</span> },
    { key: 'doc_date', label: 'Date', card: 'metric' },
    { key: 'doc_value_paise', label: 'Value', align: 'right', render: d => <Money paise={d.doc_value_paise} /> },
    { key: 'action', label: 'On the portal', render: d => gaLinkLabel(GA_IMS_PORTAL_ACTIONS, d.action) },
    { key: 'recorded', label: 'Recorded here', sortValue: d => d.recorded?.action ?? '', render: recorded },
    ...(may ? [{ key: '_record', label: '', render: d => <Button size="sm" variant="ghost" onClick={() => onRecordIms(d)}>Record an action</Button> }] : []),
  ];
  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h5 className="text-xs font-semibold uppercase tracking-wider text-slate-500">IMS — inward documents, {ims.from} to {ims.to}</h5>
        {gaShowsTest(ims) && <TestBadge />}
        <Button size="sm" variant="ghost" className="ml-auto" onClick={onClose}>Close</Button>
      </div>
      <DataTable dense serialNumber={false} rows={rows} getRowId={d => d._id} columns={columns} defaultSort={{ key: 'doc_date', dir: 'asc' }}
        empty="No inward document on the portal for these days." />
    </section>
  );
}

// The test pulls of the month (the 2B data's `test` block): under a TEST heading, apart from the match, which never takes them.
export function Gstr2bTestPulls({ test }) {
  const sm = test.match?.summary ?? null;
  const rows = (test.match?.rows ?? []).map((r, i) => ({ ...r, _id: i }));
  const tax = x => (x ? x.igst_paise + x.cgst_paise + x.sgst_paise + x.cess_paise : null);
  const columns = [
    { key: 'status', label: 'Match', card: 'title', render: r => GA_MATCH_LABELS[r.status] ?? r.status },
    { key: 'supplier', label: 'Supplier', card: 'subtitle', render: r => <span>{(r.portal ?? r.books).supplier_name || ''} <span className="font-mono text-xs text-slate-500">{(r.portal ?? r.books).supplier_gstin}</span></span> },
    { key: 'doc', label: 'Document', render: r => <span className="whitespace-nowrap">{(r.portal ?? r.books).doc_no}</span> },
    { key: 'books_tax', label: 'Tax (books)', align: 'right', render: r => (r.books ? <Money paise={tax(r.books)} /> : '—') },
    { key: 'portal_tax', label: 'Tax (test GSTR-2B)', align: 'right', render: r => (r.portal ? <Money paise={tax(r.portal)} /> : '—') },
  ];
  return (
    <section className="space-y-2 rounded-2xl border border-amber-200 bg-amber-50/40 p-3">
      <h4 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-amber-900"><TestBadge /> Test pulls — kept apart, never in the match</h4>
      <Note tone="warn">{test.note}</Note>
      <ul className="space-y-0.5 text-xs text-slate-700">
        {(test.imports ?? []).map(i => <li key={i.id}>{i.file_name} · {i.line_count} documents · pulled {fmt.dt(i.created_at)}{i.imported_by ? ` by ${i.imported_by}` : ''}</li>)}
      </ul>
      {sm && (
        <p className="text-xs text-slate-700">The newest test pull against the books: {sm.matched} matched, {sm.probable ? `${sm.probable} probable, ` : ''}{sm.amount_differs} with
          amounts that differ, {sm.books_only} in the books only, {sm.portal_only} in the test GSTR-2B only.</p>
      )}
      {rows.length > 0 && <DataTable dense serialNumber={false} rows={rows} getRowId={r => r._id} columns={columns} defaultSort={{ key: 'status', dir: 'asc' }} />}
    </section>
  );
}
