// Migration › Items: the checking screen (design 2026-11-27 §8.4–§8.6; plan docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md
// Task 8; route /general-accounting/migration?view=items). Three tabs, by keys alone (Alt+1, Alt+2, Alt+3):
//   1 Items      every Tally stock item the file's vouchers use (Show all: the unused ones too), the doubtful ones first: its group, unit,
//                where it is used and how often, its choice (an "unchecked" chip until a person checks it) and the proposal with why, its
//                candidates under it. ↑/↓ walk the candidates, then the next row; Enter takes the lit candidate and lights the next row;
//                Alt+A adds it to the ERP, Alt+L keeps its lines as ledger lines (a service), Alt+C checks the choice as it stands, Ctrl+Enter
//                confirms every confident match (a dialog names the count). Typing any letter or figure puts it in the search box, which
//                searches every ERP item (GET /general-accounting/trade/items, scope all): what it finds becomes the lit row's candidates.
//   2 Parties    the Tally parties the items' documents name: its ERP link, its sibling (a ledger of the same company), its choice. Enter opens
//                the link: a customer or vendor of the ERP, add it, its item lines as ledger lines, or leave it unlinked; Alt+A, Alt+L and
//                Alt+U do the last three at once.
//   3 Additions  what the ERP lacks (GET …/migration/additions): Download it for the ERP-side loader, and take the loader's result file back.
// Esc clears the search box (wherever the cursor is), else goes back to Migration. A save of a choice whose old item already named posted lines says that those
// lines change only when the copy is rebuilt (documents posted are final). A saved item choice goes on its row at once (Enter, Alt+A, Alt+L,
// Alt+C; final review M8); the view is read again after Ctrl+Enter, a party's choice and the additions' results, and when a table changes.
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Boxes, Download, FileUp, ListChecks, Search, Users } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, PageHeader, useToast } from '../../ui.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import { Chip } from '../SetupParts.jsx';
import useReport from '../useReport.js';
import Modal from '../shell/GaDialog.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import { gaOverlayOpen, useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaKeyLabel } from '../../../lib/general-accounting/keymatch.js';
import { gaItemConfirmable, gaItemFlat, gaItemMove, gaItemNextRow, gaItemPatchChoice, gaItemRowAt, gaItemTake } from '../../../lib/general-accounting/itemMap.js';
import { gaDownload } from './MigrationStart.jsx';
import { gaScreenKeys, selectCls } from './parts.jsx';

const GRADE = Object.freeze({ doubtful: ['Doubtful', 'amber'], none: ['None', 'bad'], confident: ['Confident', 'good'] });
const DECISION = Object.freeze({ match: 'Matched', add: 'Add to the ERP', ledger_lines: 'Ledger lines', unlinked: 'Unlinked' });
const SOURCE = Object.freeze({ product: 'product', material: 'material', tool: 'tool' });
const TABS = Object.freeze([['items', 'Items', Boxes], ['parties', 'Parties', Users], ['additions', 'Additions', ListChecks]]);
const plural = (n, word) => `${(n ?? 0).toLocaleString('en-IN')} ${word}${n === 1 ? '' : 's'}`;
const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);

function ChoiceChips({ choice }) {
  if (!choice) return <Chip tone="muted">Undecided</Chip>;
  const target = choice.target_label ? `${choice.target_label.code ? `${choice.target_label.code} ` : ''}${choice.target_label.name ?? ''}`.trim() : '';
  return (
    <span className="flex flex-wrap items-center justify-end gap-1">
      <Chip tone={choice.decision === 'match' ? 'info' : 'neutral'}>{DECISION[choice.decision] ?? choice.decision}</Chip>
      {target && <span className="text-xs font-semibold text-[#1D1D1F]">{target}</span>}
      {choice.checked ? <Chip tone="good" title={choice.checked_by ? `Checked by ${choice.checked_by}` : 'Checked'}>Checked</Chip> : <Chip tone="amber">Unchecked</Chip>}
    </span>
  );
}

export default function MigrationItems({ book, can, onBack }) {
  const toast = useToast();
  const [tab, setTab] = useState('items');
  const [show, setShow] = useState('used');
  const view = useReport(`/general-accounting/migration/items?${new URLSearchParams({ book: String(book.id), show })}`);
  const additions = useReport(tab === 'additions' ? `/general-accounting/migration/additions?${new URLSearchParams({ book: String(book.id) })}` : null);
  const data = view.data;
  const mayImport = can('import');

  // ── Items: the flat list, the light (kept by row and candidate, so a save that reorders the rows keeps it), the search ──
  const [search, setSearch] = useState('');
  const [found, setFound] = useState(null);           // { key, candidates }: what the search found for the lit row
  const [lit, setLit] = useState(null);               // { key, c }: the row's source_key, and its candidate (-1: the row itself)
  const flat = useMemo(() => gaItemFlat(data, { found }), [data, found]);
  const at = useMemo(() => {
    if (!flat.length) return -1;
    if (!lit) return 0;
    const row = flat.findIndex(e => e.kind === 'row' && e.key === lit.key);
    if (row < 0) return 0;
    const i = row + 1 + lit.c;
    return lit.c >= 0 && flat[i]?.key === lit.key ? i : row;
  }, [flat, lit]);
  const lightAt = i => {
    const e = flat[i];
    if (!e) return;
    let row = i;
    while (row > 0 && flat[row].kind !== 'row') row -= 1;
    setLit({ key: e.key, c: e.kind === 'row' ? -1 : i - row - 1 });
  };
  const litRow = gaItemRowAt(flat, at);
  const listRef = useRef(null);
  const searchRef = useRef(null);
  const rootRef = useRef(null);
  // The lit entry is kept in sight — in the list's own view and in the window's, above the key bar — when a key moves the light, when the
  // tab comes back, and when a save or a search redraws the rows under it.
  useEffect(() => {
    const box = listRef.current;
    const el = box?.querySelector(`[data-ga-entry="${at}"]`);
    if (!box || !el) return;
    const b = box.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const inBox = r.top >= b.top && r.bottom <= b.bottom;
    const inWindow = r.top >= 0 && r.bottom <= window.innerHeight - 110;
    if (!inBox || !inWindow) el.scrollIntoView?.({ block: 'center' });
  }, [at, tab, found, data]);
  useEffect(() => { rootRef.current?.focus({ preventScroll: true }); }, []);

  // The search box asks the ERP's item lookup, after a short pause; its results stand in for the lit row's candidates.
  useEffect(() => {
    const q = search.trim();
    if (!q || !litRow) { setFound(null); return undefined; }
    let gone = false;
    const timer = setTimeout(async () => {
      try {
        const side = litRow.side === 'product' ? 'sales' : 'purchase';
        const res = await api.get(`/general-accounting/trade/items?${new URLSearchParams({ book: String(book.id), side, scope: 'all', q, limit: '20' })}`);
        if (gone) return;
        setFound({ key: litRow.source_key, candidates: (res.items ?? []).map(it => ({ source: it.source, id: it.id, code: it.code ?? null, name: it.name,
          kind: it.kind ?? null, score: null, reason: 'found by the search' })) });
      } catch { /* api.js said why */ }
    }, 250);
    return () => { gone = true; clearTimeout(timer); };
    // the lit row's key, not its object: a reload of the same rows must not ask again
  }, [search, litRow?.source_key, book.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Saving ──
  const [busy, setBusy] = useState(false);
  const saved = out => {
    for (const w of out?.warnings ?? []) toast.info(w.message);
    if (out?.takes_effect === 'rebuild') toast.success(`Saved. ${out.posted_lines} posted lines named the old choice; they change when the copy is rebuilt.`);
    else toast.success('Saved');
  };
  const saveItem = async (body, after = null) => {
    if (busy || !mayImport) return;
    setBusy(true);
    try {
      const out = await api.put('/general-accounting/migration/items/choice', { book_id: book.id, ...body });
      saved(out);
      // the saved choice goes on its row: the whole view is not read again for one row (final review M8)
      view.patch(data => gaItemPatchChoice(data, body.source_key, out.choice));
      if (after) after();
      setSearch(''); setFound(null);
    } catch { /* api.js said why */ } finally { setBusy(false); }
  };
  const confirm = async keys => {
    if (busy || !mayImport) return;
    setBusy(true);
    try {
      const out = await api.post('/general-accounting/migration/items/confirm', keys ? { book_id: book.id, keys } : { book_id: book.id });
      toast.success(out.confirmed ? `Checked ${plural(out.confirmed, 'choice')}` : 'Nothing left to check');
      // Alt+C: the choices it checked go on their rows; Ctrl+Enter checks every confident one, so the view is read once
      if (keys) view.patch(data => (out.choices ?? []).reduce((d, c) => gaItemPatchChoice(d, c.source_key, c.choice), data));
      else view.reload();
    } catch { /* said */ } finally { setBusy(false); }
  };
  const [confirmOpen, setConfirmOpen] = useState(false);
  const confirmable = gaItemConfirmable(data);

  // ── Parties ──
  const parties = data?.parties ?? [];
  const [partyLit, setPartyLit] = useState(0);
  const [linking, setLinking] = useState(null);       // the party key whose link picker is open
  const party = parties[Math.min(partyLit, Math.max(parties.length - 1, 0))] ?? null;
  const saveParty = async (p, body) => {
    if (busy || !mayImport || !p) return;
    setBusy(true);
    try {
      const out = await api.put('/general-accounting/migration/parties/choice', { book_id: book.id, key: p.key, ...body });
      toast.success(`${p.name}: ${DECISION[out.choice.decision] ?? out.choice.decision}`);
      if (out.link_kept) toast.info(`${p.name}'s ERP link stays as it is: moving or clearing a link is an admin's.`);
      setLinking(null);
      view.reload();
    } catch { /* said */ } finally { setBusy(false); }
  };

  // ── Additions ──
  const resultsRef = useRef(null);
  const download = async () => {
    try {
      const list = await api.get(`/general-accounting/migration/additions?${new URLSearchParams({ book: String(book.id), download: '1' })}`);
      gaDownload(new Blob([JSON.stringify(list, null, 2)], { type: 'application/json' }), `erp-additions-${book.code ?? book.id}.json`);
    } catch { /* said */ }
  };
  const takeResults = async file => {
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const out = await api.post('/general-accounting/migration/additions/results', { book_id: book.id, results: parsed?.results ?? [] });
      toast.success(`Took back ${plural(out.taken, 'result')}${out.unknown?.length ? `; ${out.unknown.length} named nothing on the list` : ''}`);
      additions.reload();
      view.reload();
    } catch (e) {
      if (e instanceof SyntaxError) toast.error("That file isn't the loader's result file (JSON).");
    } finally { if (resultsRef.current) resultsRef.current.value = ''; }
  };

  // ── Keys ──
  const typing = () => document.activeElement === searchRef.current;
  const live = () => !gaOverlayOpen() && linking == null;
  const move = key => {
    if (tab === 'parties') {
      const n = parties.length;
      if (!n) return;
      const next = key === 'Down' ? Math.min(partyLit + 1, n - 1) : key === 'Up' ? Math.max(partyLit - 1, 0)
        : key === 'PageDown' ? Math.min(partyLit + 10, n - 1) : key === 'PageUp' ? Math.max(partyLit - 10, 0) : partyLit;
      setPartyLit(next);
      return;
    }
    const next = gaItemMove(flat, at, key);
    if (next >= 0) lightAt(next);
  };
  const enter = () => {
    if (tab === 'parties') { if (party) setLinking(party.key); return; }
    const take = gaItemTake(flat, at);
    if (!take) return;
    const next = flat[gaItemNextRow(flat, at)];
    saveItem(take, () => { if (next && next.key !== take.source_key) setLit({ key: next.key, c: -1 }); });
  };
  const decide = decision => {
    if (tab === 'parties') { if (party) saveParty(party, { decision }); return; }
    if (litRow && decision !== 'unlinked') saveItem({ source_key: litRow.source_key, decision });
  };
  const check = () => {
    if (tab === 'parties') {
      const c = party?.choice;
      if (party && c) saveParty(party, { decision: c.decision, party_type: c.target?.party_type, party_id: c.target?.party_id });
      return;
    }
    if (litRow?.choice) confirm([litRow.source_key]);
  };
  const esc = () => {
    if (linking != null) { setLinking(null); return; }
    // a search typed is the first thing Esc takes back, wherever the cursor is; then the screen
    if (typing() || search) { setSearch(''); setFound(null); rootRef.current?.focus({ preventScroll: true }); return; }
    onBack();
  };
  const onList = () => live() && tab !== 'additions';
  const keys = [
    { key: 'Down', label: 'Next', run: () => move('Down'), when: onList, inInputs: true },
    { key: 'Up', label: 'Previous', run: () => move('Up'), when: onList, inInputs: true },
    { key: 'PageDown', label: 'Ten rows down', run: () => move('PageDown'), when: onList, inInputs: true },
    { key: 'PageUp', label: 'Ten rows up', run: () => move('PageUp'), when: onList, inInputs: true },
    { key: 'Enter', label: tab === 'parties' ? 'Link the party' : 'Take the lit item', run: enter, when: () => onList() && mayImport, inInputs: true, bar: true },
    // The choices are Alt keys, as GA's other screen actions are, so a search typed from the list never changes a choice first (final review I5).
    { key: 'Alt+A', label: 'Add to the ERP', run: () => decide('add'), when: () => onList() && mayImport, inInputs: true, bar: true },
    { key: 'Alt+L', label: 'Ledger lines', run: () => decide('ledger_lines'), when: () => onList() && mayImport, inInputs: true, bar: true },
    { key: 'Alt+U', label: 'Leave unlinked', run: () => decide('unlinked'), when: () => live() && tab === 'parties' && mayImport, inInputs: true, bar: true },
    { key: 'Alt+C', label: 'Check it as it stands', run: check, when: () => onList() && mayImport, inInputs: true, bar: true },
    { key: 'Ctrl+Enter', label: 'Confirm the confident ones', run: () => setConfirmOpen(true), when: () => live() && tab === 'items' && mayImport && confirmable > 0, inInputs: true, bar: true },
    { key: 'Alt+1', label: 'Items', run: () => setTab('items'), when: live, inInputs: true },
    { key: 'Alt+2', label: 'Parties', run: () => setTab('parties'), when: live, inInputs: true },
    { key: 'Alt+3', label: 'Additions', run: () => setTab('additions'), when: live, inInputs: true },
    { key: 'Esc', label: 'Back', run: esc, when: () => !gaOverlayOpen(), inInputs: true, bar: true },
  ];
  useGaHotkeys(gaScreenKeys(keys), { scope: 'Migration items' });

  // Every printable key typed on the Items tab outside the box goes into it: the screen's own keys are Alt keys, so a search can start with any letter.
  const tabRef = useRef(tab);
  tabRef.current = tab;
  useEffect(() => {
    const toSearch = e => {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return;
      if (typeof e.key !== 'string' || e.key.length !== 1 || tabRef.current !== 'items' || gaOverlayOpen()) return;
      const el = document.activeElement;
      const input = searchRef.current;
      if (!input || el === input || (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName || '')))) return;
      input.focus();
    };
    window.addEventListener('keydown', toSearch, true);
    return () => window.removeEventListener('keydown', toSearch, true);
  }, []);

  const counts = data?.counts;
  const list = additions.data?.rows ?? [];
  const byKind = list.reduce((m, r) => ({ ...m, [r.kind]: (m[r.kind] ?? 0) + 1 }), {});
  const checkedCount = list.filter(r => r.checked).length;

  return (
    <div ref={rootRef} tabIndex={-1} className="outline-none">
      <PageHeader title="Migration › Items" subtitle={`${book.name} · Tally's stock items and parties, matched to the ERP's own — doubtful ones first`}
        actions={<Button variant="secondary" onClick={onBack}><ArrowLeft size={14} /> Migration (Esc)</Button>} />
      <div className="mb-3 flex flex-wrap items-center gap-2" role="tablist" aria-label="Items, parties and additions">
        {TABS.map(([id, label, Icon], i) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
            className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-sm font-semibold ${tab === id ? 'bg-[#1D1D1F] text-white' : 'bg-white/70 text-[#1D1D1F] ring-1 ring-[#1D1D1F]/[0.08]'}`}>
            <Icon size={14} /> {label} <span className="text-[11px] opacity-70">{i + 1}</span>
          </button>
        ))}
      </div>
      <LoadNotice failed={view.failed} shown={Boolean(data)} what="the items" onRetry={view.reload} />
      {data && !data.import_id && (
        <p className="rounded-2xl border border-[#1D1D1F]/[0.07] bg-white/70 px-4 py-6 text-center text-sm text-[#6E6E73]">
          No items import yet: on Migration, choose the Tally Day Book and Import the items.
        </p>
      )}

      {data?.import_id && tab === 'items' && (
        <section className="ci-form-panel">
          <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
            {counts && [['Doubtful', counts.doubtful, 'amber'], ['None', counts.none, 'bad'], ['Confident', counts.confident, 'good'],
              ['Unchecked', counts.unchecked, 'amber'], ['Checked', counts.checked, 'good'], ['Shown', counts.total, 'neutral']].map(([label, n, tone]) => (
              <Chip key={label} tone={tone}>{label} {n}</Chip>
            ))}
            <label className="ml-auto flex items-center gap-1.5 text-[#6E6E73]">
              <input type="checkbox" checked={show === 'all'} onChange={e => setShow(e.target.checked ? 'all' : 'used')} /> Show the unused items too
            </label>
          </div>
          <div className="relative mb-2">
            <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[#86868B]" />
            <input ref={searchRef} value={search} onChange={e => setSearch(e.target.value)} placeholder="Search every ERP item for the lit row…"
              aria-label="Search the ERP's items" className={`${selectCls} pl-8`} />
          </div>
          <div ref={listRef} className="max-h-[62vh] overflow-y-auto rounded-xl ring-1 ring-[#1D1D1F]/[0.06]" role="listbox" aria-label="Tally items">
            {!flat.length && <p className="px-4 py-6 text-center text-sm text-[#6E6E73]">Nothing to check.</p>}
            {flat.map((e, i) => {
              const on = i === at;
              if (e.kind === 'row') {
                const r = e.row;
                const [gradeLabel, tone] = has(GRADE, r.proposal?.grade) ? GRADE[r.proposal.grade] : ['—', 'muted'];
                return (
                  <div key={`r-${e.key}`} data-ga-entry={i} role="option" aria-selected={on} onClick={() => lightAt(i)}
                    className={`cursor-default border-t border-[#1D1D1F]/[0.05] px-3 py-2 first:border-t-0 ${on ? 'bg-[#0A84FF]/[0.08]' : ''}`}>
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <span className="font-semibold">{r.name}</span>
                        <span className="ml-2 text-[11px] text-[#86868B]">{[r.group, r.unit, r.hsn ? `HSN ${r.hsn}` : null, plural(r.used, 'line')].filter(Boolean).join(' · ')}</span>
                        {r.parties?.length > 0 && <div className="text-[11px] text-[#86868B]">{r.parties.map(p => `${p.name} (${p.lines})`).join(', ')}</div>}
                      </div>
                      <ChoiceChips choice={r.choice} />
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-[#6E6E73]"><Chip tone={tone}>{gradeLabel}</Chip> {r.proposal?.reason}</div>
                  </div>
                );
              }
              const c = e.candidate;
              return (
                <div key={`c-${e.key}-${c.source}-${c.id}`} data-ga-entry={i} role="option" aria-selected={on} onClick={() => lightAt(i)}
                  onDoubleClick={() => { lightAt(i); saveItem({ source_key: e.key, decision: 'match', item_source: c.source, item_id: c.id }); }}
                  className={`cursor-default py-1 pl-8 pr-3 text-sm ${on ? 'bg-[#0A84FF]/[0.12] font-semibold' : 'text-[#1D1D1F]'}`}>
                  <span className="text-[#86868B]">→ </span>{c.code ? <span className="tabular-nums">{c.code} </span> : null}{c.name}
                  <span className="ml-2 text-[11px] font-normal text-[#86868B]">{[SOURCE[c.source] ?? c.source, c.kind || null, c.score != null ? `score ${c.score}` : null, c.reason].filter(Boolean).join(' · ')}</span>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {data?.import_id && tab === 'parties' && (
        <section className="ci-form-panel">
          {!parties.length && <p className="text-sm text-[#6E6E73]">No party on the items' documents.</p>}
          <ul className="divide-y divide-[#1D1D1F]/[0.05] text-sm" role="listbox" aria-label="Tally parties">
            {parties.map((p, i) => {
              const on = i === partyLit;
              const type = p.side === 'purchase' ? 'vendor' : 'customer';
              return (
                <li key={p.key} role="option" aria-selected={on} onClick={() => setPartyLit(i)} className={`px-3 py-2 ${on ? 'bg-[#0A84FF]/[0.08]' : ''}`}>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <span className="font-semibold">{p.name}</span>
                      <span className="ml-2 text-[11px] text-[#86868B]">{p.side === 'purchase' ? 'supplier' : 'customer'} · {plural(p.used_lines, 'line')}</span>
                      <div className="text-[11px] text-[#6E6E73]">
                        {p.link ? `Linked to the ERP ${p.link.party_type} ${p.link.name ?? `#${p.link.party_id}`}`
                          : p.sibling_of ? `One company with ${p.sibling_of}: its lines take that one's items`
                            : p.proposal ? `Proposed: ${p.proposal.name} (the same ${p.proposal.source === 'gstin' ? 'GSTIN' : 'name'})` : 'No ERP party proposed'}
                      </div>
                    </div>
                    {p.choice
                      ? <span className="flex items-center gap-1"><Chip tone="info">{DECISION[p.choice.decision] ?? p.choice.decision}</Chip>{p.choice.checked ? <Chip tone="good">Checked</Chip> : <Chip tone="amber">Unchecked</Chip>}</span>
                      : <Chip tone="muted">Undecided</Chip>}
                  </div>
                  {linking === p.key && (
                    <select autoFocus className={`${selectCls} mt-2`} defaultValue="" aria-label={`What ${p.name} is`}
                      onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setLinking(null); } }}
                      onChange={e => {
                        const v = e.target.value;
                        if (!v) return;
                        if (v.startsWith('match:')) {
                          const [, t, id] = v.split(':');
                          saveParty(p, { decision: 'match', party_type: t, party_id: Number(id) });
                        } else saveParty(p, { decision: v });
                      }}>
                      <option value="">— what is {p.name}? —</option>
                      {p.proposal && <option value={`match:${p.proposal.party_type}:${p.proposal.party_id}`}>Link to {p.proposal.name} (proposed)</option>}
                      {(data.erp_parties ?? []).filter(x => x.party_type === type).map(x => (
                        <option key={`${x.party_type}-${x.id}`} value={`match:${x.party_type}:${x.id}`}>Link to {x.name}{x.gstin ? ` · ${x.gstin}` : ''}</option>
                      ))}
                      <option value="add">Add it to the ERP</option>
                      <option value="ledger_lines">Never an ERP party: its item lines as ledger lines</option>
                      <option value="unlinked">Leave it unlinked</option>
                    </select>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {data?.import_id && tab === 'additions' && (
        <section className="ci-form-panel">
          <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
            {['customer', 'vendor', 'product', 'material'].map(k => <Chip key={k} tone="neutral">{plural(byKind[k] ?? 0, k)}</Chip>)}
            <Chip tone="good">{checkedCount} checked</Chip><Chip tone="amber">{list.length - checkedCount} unchecked</Chip>
            <span className="ml-auto flex flex-wrap gap-2">
              <Button variant="secondary" onClick={download} disabled={!list.length}><Download size={14} /> Download the list</Button>
              <input ref={resultsRef} type="file" accept=".json,application/json" className="hidden" onChange={e => takeResults(e.target.files?.[0])} />
              <Button variant="secondary" onClick={() => resultsRef.current?.click()} disabled={!mayImport}><FileUp size={14} /> Take back the loader's results</Button>
            </span>
          </div>
          <LoadNotice failed={additions.failed} shown={Boolean(additions.data)} what="the additions" onRetry={additions.reload} />
          {additions.data && !list.length && <p className="text-sm text-[#6E6E73]">Nothing is marked to add to the ERP.</p>}
          {list.length > 0 && (
            <table className="w-full text-sm">
              <thead><tr className="text-left text-[11px] uppercase tracking-wide text-[#86868B]"><th className="py-1">What</th><th>Name</th><th>For the ERP</th><th>State</th></tr></thead>
              <tbody>
                {list.map(r => (
                  <tr key={r.key} className="border-t border-[#1D1D1F]/[0.05]">
                    <td className="py-1.5 pr-2 text-xs">{r.kind}</td>
                    <td className="py-1.5 pr-2 font-semibold">{r.name}</td>
                    <td className="py-1.5 pr-2 text-xs text-[#6E6E73]">{[r.segment, r.gstin, r.product_type, r.category, r.unit, r.hsn ? `HSN ${r.hsn}` : null,
                      r.customer_id ? `under customer #${r.customer_id}` : r.customer_key ? `under ${list.find(x => x.key === r.customer_key)?.name ?? r.customer_key.replace(/^party:/, '')} (to be added)` : null].filter(Boolean).join(' · ')}</td>
                    <td className="py-1.5 text-xs">{r.erp_id ? <Chip tone="good">In the ERP #{r.erp_id}</Chip> : r.checked ? <Chip tone="info">Checked</Chip> : <Chip tone="amber">Unchecked</Chip>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="mt-3 text-xs text-[#86868B]">The ERP-side loader (scripts/erp-additions-load.mjs) makes these through the ERP's own code; a live run leaves the unchecked rows out.</p>
        </section>
      )}

      <KeyBar bindings={keys} />
      <Modal open={confirmOpen} onClose={() => setConfirmOpen(false)} title="Confirm the confident matches" icon={ListChecks} size="sm"
        keys={[{ key: gaKeyLabel('Enter'), label: 'Confirm' }, { key: gaKeyLabel('Esc'), label: 'Cancel' }]}
        footer={<><Button variant="secondary" onClick={() => setConfirmOpen(false)}>Cancel</Button>
          <Button autoFocus onClick={() => { setConfirmOpen(false); confirm(null); }} disabled={busy}>Check {plural(confirmable, 'choice')}</Button></>}>
        <p className="text-sm">{plural(confirmable, 'item')} {confirmable === 1 ? 'has' : 'have'} a confident match proposed. They are checked as proposed, in your name.</p>
      </Modal>
    </div>
  );
}
