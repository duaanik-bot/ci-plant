// Setup › Features (master design row C1; Tally's F11 "Company features", Shift+F11 here because a browser keeps F11): what this book
// uses. Props: { book, can }.
//
// One job: the list of features, each switched on or off for this book, with what it serves and how many records stand behind it now.
// Switching a feature off only steps its screens aside: nothing recorded is deleted or hidden from the books, the reports or an export,
// and switching it back on finds everything as it was. Multi-currency comes in a later build, so it is off and cannot be switched on.
// Changes are made on the list and accepted together (Ctrl+A), like Tally's F11 screen; Esc puts back what was there. An Admin's.
//
//   GET /general-accounting/books/:id/features      the switches, the table they come from, what each serves (view)
//   PUT /general-accounting/books/:id/features      { features: { key: true | false } }: only the keys sent move (admin)
import { useMemo, useState } from 'react';
import { api, fmt } from '../../../api.js';
import { Button, useToast } from '../../ui.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import { Chip } from '../SetupParts.jsx';
import useNoAnswer from '../useNoAnswer.js';
import KeyBar from '../shell/KeyBar.jsx';
import { useGaCrumb } from '../shell/ModuleHeader.jsx';
import { Skeletons, useCoreRead } from './CoreParts.jsx';
import { useGaFeatures } from './useGaFeatures.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaFeatureChanges } from '../../../lib/general-accounting/core.js';

const IN_USE = {
  gst: n => `${n} GST row${n === 1 ? '' : 's'} on vouchers`, tds: n => `${n} TDS row${n === 1 ? '' : 's'}`, tcs: n => `${n} TCS row${n === 1 ? '' : 's'}`,
  bill_wise: n => `${n} open bill${n === 1 ? '' : 's'}`, dimensions: n => `${n} dimension${n === 1 ? '' : 's'} on`, budgets: n => `${n} budget${n === 1 ? '' : 's'}`,
  documents_inbox: n => `${n} document${n === 1 ? '' : 's'}`, integrations: n => `${n} posting rule${n === 1 ? '' : 's'} on`,
};

export default function FeatureSwitches({ book, can }) {
  useGaCrumb('Features');
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const shared = useGaFeatures(book);
  const { data, failed, reload } = useCoreRead(`/general-accounting/books/${book.id}/features`);
  const [draft, setDraft] = useState(null);          // the switches as changed on screen, before they are accepted
  const [busy, setBusy] = useState(false);
  const mayEdit = can('admin');
  const shown = draft ?? data?.features ?? null;
  const changes = useMemo(() => (data && draft ? gaFeatureChanges(data.features, draft) : []), [data, draft]);

  const flip = f => {
    if (!mayEdit || f.locked || !shown) return;
    setDraft({ ...shown, [f.key]: !shown[f.key] });
  };
  const accept = async () => {
    if (!changes.length || busy) return;
    setBusy(true);
    try {
      const done = await api.put(`/general-accounting/books/${book.id}/features`, { features: Object.fromEntries(changes.map(c => [c.key, c.to])) });
      toast.success(done.changes.map(c => `${c.label} ${c.to ? 'on' : 'off'}`).join(' · ') || 'Nothing changed');
      for (const w of done.warnings) toast.info(w.message);
      setDraft(null);
      await Promise.all([reload(), shared.reload()]);
    } catch (e) { noAnswer(e); await reload(); } finally { setBusy(false); }
  };

  const keys = [
    mayEdit && { key: 'Ctrl+A', label: 'Accept', bar: true, when: () => changes.length > 0 && !busy, run: accept },
    mayEdit && { key: 'Esc', label: 'Put back', bar: true, when: () => changes.length > 0, run: () => setDraft(null) },
  ].filter(Boolean);
  useGaHotkeys(keys, { scope: 'Features' });

  return (
    <div className="max-w-4xl">
      <p className="mb-3 text-xs text-[#6E6E73]">
        What {book.name} uses. A feature switched off steps its screens aside; nothing recorded is deleted, and the reports and exports keep it.
        {mayEdit ? ' Click a feature to switch it, then accept.' : ' Only an Admin switches a feature.'}
        {data?.updated_by && ` Last changed by ${data.updated_by}, ${fmt.dt(data.updated_at)}.`}
      </p>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the features" onRetry={reload} />
      {!data && !failed && <Skeletons rows={11} />}
      {data && shown && (
        <ul className="grid grid-cols-1 gap-2 md:grid-cols-2" aria-label="Features">
          {data.catalogue.map(f => {
            const on = shown[f.key] === true;
            const moved = changes.some(c => c.key === f.key);
            const used = Object.prototype.hasOwnProperty.call(IN_USE, f.key) ? data.in_use?.[f.key] ?? 0 : 0;
            return (
              <li key={f.key}>
                <button type="button" role="switch" aria-checked={on} disabled={!mayEdit || f.locked} onClick={() => flip(f)}
                  className={`flex w-full items-start gap-3 rounded-2xl border px-4 py-3 text-left transition ${moved ? 'border-[#0A84FF]/40 bg-[#E1EFFF]/60' : 'border-white/70 bg-white/60'} ${mayEdit && !f.locked ? 'hover:bg-white' : 'cursor-default'}`}>
                  <span aria-hidden className={`mt-0.5 flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition ${on ? 'bg-[#0A84FF]' : 'bg-[#1D1D1F]/15'}`}>
                    <span className={`h-4 w-4 rounded-full bg-white shadow transition ${on ? 'translate-x-4' : ''}`} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-semibold text-[#1D1D1F]">{f.label}</span>
                      {f.locked && <Chip tone="muted">Later build</Chip>}
                      {moved && <Chip tone="info">{on ? 'On when accepted' : 'Off when accepted'}</Chip>}
                    </span>
                    <span className="mt-0.5 block text-xs text-[#6E6E73]">{f.about}</span>
                    {used > 0 && <span className="mt-0.5 block text-[11px] text-[#86868B]">{IN_USE[f.key](used)} in this book</span>}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {mayEdit && changes.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button onClick={accept} disabled={busy}>{busy ? 'Saving…' : `Accept ${changes.length} change${changes.length === 1 ? '' : 's'}`}</Button>
          <Button variant="secondary" onClick={() => setDraft(null)} disabled={busy}>Put back</Button>
        </div>
      )}
      <KeyBar bindings={keys} />
    </div>
  );
}
