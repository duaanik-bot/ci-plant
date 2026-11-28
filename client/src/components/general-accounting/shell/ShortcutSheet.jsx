// ShortcutSheet: the keys, on F1 or ? (Ctrl+F1 opens it on this screen's keys) — S9, master design §5.
//
//   This screen   every binding live right now, grouped by scope, innermost first (hotkeys.js gaActiveBindings): the dialog's,
//                 the screen's, then the shell's. It follows what is mounted, so it never lists a key that does nothing.
//   Tally keys    every row of Anik's Tally list (keys.js GA_KEY_ROWS) with what General Accounting does with it, where, and its
//                 status: bound · ERP screen · not in General Accounting · browser key (and its alternative); then General
//                 Accounting's own keys (GA_EXTRA_KEYS) and each screen's own (GA_SCREEN_KEYS). A filter narrows it by any word, and
//                 the status chips by status.
//   Browser       what Chrome keeps for itself, and the installed-app note.
import { Fragment, useEffect, useMemo, useState } from 'react';
import { Tabs } from '../../ui.jsx';
import Modal from './GaDialog.jsx';
import { gaActiveBindings, gaOnBindingsChange } from '../../../lib/general-accounting/hotkeys.js';
import { GA_BROWSER_RESERVED, gaKeyLabel } from '../../../lib/general-accounting/keymatch.js';
import { GA_BROWSER_NOTES, GA_EXTRA_KEYS, GA_KEY_ROWS, GA_KEY_SECTIONS, GA_KEY_STATUS, GA_SCREEN_KEYS } from '../../../lib/general-accounting/keys.js';
import { Kbd } from './GaMenu.jsx';

const STATUS_TONE = {
  bound: 'bg-emerald-50 text-emerald-700',
  erp: 'bg-violet-50 text-violet-700',
  none: 'bg-[#1D1D1F]/[0.05] text-[#6E6E73]',
  reserved: 'bg-amber-50 text-amber-800',
};

// Every key mounted beneath the sheet (they stand back only while a dialog — this one — is open).
function useLiveBindings() {
  const [, bump] = useState(0);
  useEffect(() => gaOnBindingsChange(() => bump(n => n + 1)), []);
  return gaActiveBindings({ whatever: true });
}

function Here() {
  const live = useLiveBindings();
  const scopes = [];
  for (const b of live) {
    let s = scopes.find(x => x.scope === b.scope);
    if (!s) { s = { scope: b.scope, keys: [] }; scopes.push(s); }
    if (!s.keys.some(k => k.key === b.key)) s.keys.push(b);
  }
  // The Gateway's letters are many and say themselves on the screen; the sheet keeps their scope short.
  return (
    <div className="grid gap-4 md:grid-cols-2">
      {scopes.map(s => (
        <div key={s.scope} className="ci-form-panel">
          <div className="ci-form-panel-title"><span>{s.scope}</span></div>
          <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1.5 text-sm">
            {s.keys.map(k => (
              <Fragment key={k.key}>
                <dt className="whitespace-nowrap"><Kbd>{gaKeyLabel(k.key)}</Kbd></dt>
                <dd className="text-[#1D1D1F]">{k.label}</dd>
              </Fragment>
            ))}
          </dl>
        </div>
      ))}
      {!scopes.length && <p className="text-sm text-[#6E6E73]">No keys are bound on this screen.</p>}
    </div>
  );
}

const rowText = r => [r.item, r.does, r.tally, r.action, r.scope, r.note, r.key, GA_KEY_STATUS[r.status]?.label].filter(Boolean).join(' ').toLowerCase();

function TallyTable() {
  const [filter, setFilter] = useState('');
  const [status, setStatus] = useState('');
  const words = useMemo(() => filter.trim().toLowerCase().split(/\s+/).filter(Boolean), [filter]);
  const shown = useMemo(() => GA_KEY_ROWS.filter(r => (!status || r.status === status) && words.every(w => rowText(r).includes(w))), [words, status]);
  const counts = useMemo(() => Object.fromEntries(Object.keys(GA_KEY_STATUS).map(s => [s, GA_KEY_ROWS.filter(r => r.status === s).length])), []);
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <input value={filter} onChange={e => setFilter(e.target.value)} placeholder="Filter: a key, a Tally action, a screen…" aria-label="Filter the keys"
          className="h-9 min-w-[220px] flex-1 rounded-full border border-[#1D1D1F]/[0.10] bg-white/80 px-4 text-sm outline-none focus:border-[#0064D2]/50" />
        {[['', `All ${GA_KEY_ROWS.length}`], ...Object.entries(GA_KEY_STATUS).map(([k, v]) => [k, `${v.label} ${counts[k]}`])].map(([k, label]) => (
          <button key={k || 'all'} type="button" onClick={() => setStatus(k)} aria-pressed={status === k}
            className={`rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${status === k ? 'bg-[#1D1D1F] text-white' : 'bg-[#1D1D1F]/[0.05] text-[#6E6E73] hover:text-[#1D1D1F]'}`}>
            {label}
          </button>
        ))}
      </div>
      <div className="max-h-[52vh] overflow-y-auto rounded-2xl border border-[#1D1D1F]/[0.06]">
        <table className="w-full text-left text-sm">
          <thead className="sticky top-0 bg-white/95 text-[11px] uppercase tracking-wide text-[#86868B] backdrop-blur">
            <tr><th className="px-3 py-2">Tally</th><th className="px-3 py-2">In Tally</th><th className="px-3 py-2">General Accounting</th><th className="px-3 py-2">Status</th></tr>
          </thead>
          <tbody>
            {GA_KEY_SECTIONS.map(sec => {
              const rows = shown.filter(r => r.section === sec.no);
              if (!rows.length) return null;
              return (
                <Fragment key={sec.no}>
                  <tr><td colSpan={4} className="bg-[#1D1D1F]/[0.03] px-3 py-1.5 text-[11px] font-bold uppercase tracking-[0.1em] text-[#6E6E73]">{sec.no}. {sec.title}</td></tr>
                  {rows.map(r => (
                    <tr key={`${r.section}:${r.item}`} className="border-t border-[#1D1D1F]/[0.05] align-top">
                      <td className="whitespace-nowrap px-3 py-2 font-mono text-xs text-[#1D1D1F]">{r.tally}</td>
                      <td className="px-3 py-2 text-[#1D1D1F]">{r.does}</td>
                      <td className="px-3 py-2">
                        {r.status === 'none' ? <span className="text-[#6E6E73]">—</span> : (
                          <span className="text-[#1D1D1F]">
                            {r.key && <><Kbd>{gaKeyLabel(r.key)}</Kbd>{r.also?.map(a => <Fragment key={a}> <Kbd>{gaKeyLabel(a)}</Kbd></Fragment>)} </>}
                            {r.action}
                            {r.scope && <span className="text-xs text-[#86868B]"> · {r.scope}{r.by && r.by !== 'shell' && r.by !== 'browser' ? ` (${r.by})` : ''}</span>}
                          </span>
                        )}
                        {r.note && <div className="mt-0.5 text-xs text-[#6E6E73]">{r.note}</div>}
                      </td>
                      <td className="px-3 py-2"><span className={`whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS_TONE[r.status]}`}>{GA_KEY_STATUS[r.status].label}</span></td>
                    </tr>
                  ))}
                </Fragment>
              );
            })}
            {(!status || status === 'bound') && words.length === 0 && (
              <>
                <tr><td colSpan={4} className="bg-[#1D1D1F]/[0.03] px-3 py-1.5 text-[11px] font-bold uppercase tracking-[0.1em] text-[#6E6E73]">General Accounting's own keys</td></tr>
                {GA_EXTRA_KEYS.map(x => (
                  <tr key={x.key} className="border-t border-[#1D1D1F]/[0.05]">
                    <td className="px-3 py-2 text-xs text-[#86868B]">—</td>
                    <td className="px-3 py-2 text-[#6E6E73]">Not in Tally</td>
                    <td className="px-3 py-2 text-[#1D1D1F]"><Kbd>{gaKeyLabel(x.key)}</Kbd> {x.action}</td>
                    <td className="px-3 py-2"><span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS_TONE.bound}`}>Ours</span></td>
                  </tr>
                ))}
                <tr><td colSpan={4} className="bg-[#1D1D1F]/[0.03] px-3 py-1.5 text-[11px] font-bold uppercase tracking-[0.1em] text-[#6E6E73]">Each screen's own keys</td></tr>
                {GA_SCREEN_KEYS.map(x => (
                  <tr key={`${x.scope}:${x.key}`} className="border-t border-[#1D1D1F]/[0.05]">
                    <td className="px-3 py-2 text-xs text-[#86868B]">—</td>
                    <td className="px-3 py-2 text-[#6E6E73]">Not in Tally</td>
                    <td className="px-3 py-2 text-[#1D1D1F]"><Kbd>{gaKeyLabel(x.key)}</Kbd> {x.action}<span className="text-xs text-[#86868B]"> · {x.scope}</span></td>
                    <td className="px-3 py-2"><span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS_TONE.bound}`}>Ours</span></td>
                  </tr>
                ))}
              </>
            )}
          </tbody>
        </table>
        {!shown.length && <p className="px-3 py-6 text-center text-sm text-[#6E6E73]">No key matches.</p>}
      </div>
    </div>
  );
}

function Browser() {
  return (
    <div className="space-y-3 text-sm text-[#1D1D1F]">
      {GA_BROWSER_NOTES.map(n => <p key={n.slice(0, 30)}>{n}</p>)}
      <div className="ci-form-panel">
        <div className="ci-form-panel-title"><span>Keys the browser keeps</span></div>
        <div className="flex flex-wrap gap-1.5">{GA_BROWSER_RESERVED.map(k => <Kbd key={k}>{gaKeyLabel(k)}</Kbd>)}</div>
      </div>
    </div>
  );
}

export default function ShortcutSheet({ openAt = 'here', onClose }) {
  const [tab, setTab] = useState(openAt);
  return (
    <Modal open size="xl" onClose={onClose} title="Keyboard · General Accounting">
      <Tabs active={tab} onChange={setTab} tabs={[
        { key: 'here', label: 'This screen' },
        { key: 'tally', label: 'Tally keys', count: GA_KEY_ROWS.length },
        { key: 'browser', label: 'Browser' },
      ]} />
      {tab === 'here' && <Here />}
      {tab === 'tally' && <TallyTable />}
      {tab === 'browser' && <Browser />}
    </Modal>
  );
}
