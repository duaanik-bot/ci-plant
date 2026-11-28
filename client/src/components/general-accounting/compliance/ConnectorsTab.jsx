// Compliance › Connectors (design §11; the GST portal link, design 2026-11-21 plan Task 3): the GST link's panel first, in place of the
// GSP's card (GstLinkPanel.jsx: the mode, the provider and its variables, the logins, the request log), then the other connectors. The
// IRP and the e-way bill system go through the same GSP, so their cards say so, with the link's mode and their login. The rest are "Not
// connected" in this build: each card says what it would do, what it needs (a provider contract or account, credentials in environment
// variables, a sandbox first), the NAMES of its variables and whether each is set on the server (never a value), and the local workflow
// that works meanwhile. e-Invoice and e-way bill also say whether they would be required, from the active rules and the tax profile.
// The line on top is the link's mode and what it does (gstLink.js gaConnectorsNote). The link refuses a login limited to some
// departments, so for one it is never asked, and the panel says why.
//
//   GET /general-accounting/connectors?book
//   GET /general-accounting/books/:bookId/gst-link
import { PlugZap } from 'lucide-react';
import useReport from '../useReport.js';
import { LoadNotice } from '../ReportParts.jsx';
import { GA_LOGIN_STATES, GA_LOGIN_TONES, gaConnectorsNote, gaLinkLabel, gaLinkTone, gaShowsTest } from '../../../lib/general-accounting/gstLink.js';
import GstLinkPanel from './GstLinkPanel.jsx';
import { LinkChip, Note, TestBadge, useCompliance } from './parts.jsx';

export default function ConnectorsTab() {
  const { book, version } = useCompliance();
  const { data, failed, reload } = useReport(`/general-accounting/connectors?book=${book.id}`, version);
  const link = useReport(book.scoped ? null : `/general-accounting/books/${book.id}/gst-link`, version);
  const connectors = data?.connectors ?? [];
  const gsp = connectors.find(c => c.code === 'gsp') ?? null;
  return (
    <div className="space-y-4">
      <Note tone="quiet">{gaConnectorsNote(link.data, { scoped: book.scoped === true })}</Note>
      <GstLinkPanel link={link} connector={gsp} />
      <LoadNotice failed={failed} shown={Boolean(data)} what="the connectors" onRetry={reload} />
      <div className="grid gap-3 lg:grid-cols-2">
        {connectors.filter(c => c.code !== 'gsp').map(c => (
          <div key={c.code} className="rounded-2xl border border-[#1D1D1F]/[0.07] bg-white/70 p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2"><PlugZap size={16} className="text-slate-400" /><h4 className="font-semibold">{c.label}</h4></div>
              <span className="flex items-center gap-1.5">
                <span className="rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-semibold text-gray-600">{c.status_text}</span>
                {c.link && gaShowsTest(c.link) && <TestBadge />}
              </span>
            </div>
            <p className="mt-2 text-sm text-slate-700">{c.does}</p>
            {c.link && (
              <p className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-slate-700">
                <span className="font-semibold text-slate-500">Through the GST link above:</span>
                <span>{c.link.mode_label}</span>
                {c.link.mode !== 'off' && (c.link.login
                  ? <LinkChip tone={gaLinkTone(GA_LOGIN_TONES, c.link.login.state)}>login {gaLinkLabel(GA_LOGIN_STATES, c.link.login.state)}</LinkChip>
                  : <LinkChip>login not connected</LinkChip>)}
                <span className="text-slate-500">— its login is connected and disconnected in the panel above.</span>
              </p>
            )}
            {c.required && <Note className="mt-2" tone={c.required.state === 'required' ? 'info' : 'warn'}>{c.required.why}</Note>}
            <dl className="mt-3 space-y-1.5 text-xs">
              <div><dt className="inline font-semibold text-slate-500">Needs: </dt><dd className="inline text-slate-700">{c.needs}</dd></div>
              <div>
                <dt className="inline font-semibold text-slate-500">Environment variables: </dt>
                <dd className="inline">{c.env.map(v => (
                  <span key={v.name} className={`mr-1.5 inline-block rounded-md px-1.5 py-0.5 font-mono ${v.present ? 'bg-emerald-50 text-emerald-700' : 'bg-[#1D1D1F]/[0.05] text-slate-600'}`}>
                    {v.name}{v.present ? ' · set' : ''}
                  </span>
                ))}</dd>
              </div>
              <div><dt className="inline font-semibold text-slate-500">Meanwhile: </dt><dd className="inline text-slate-700">{c.local}</dd></div>
            </dl>
          </div>
        ))}
      </div>
    </div>
  );
}
