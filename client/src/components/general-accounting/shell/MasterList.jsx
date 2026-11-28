// MasterList: Create and Alter (S9, master design §8.3) — Tally's List of Masters as a type-to-filter list in sections: Accounting
// masters (Group, Ledger, Voucher type and numbering, Cost centre or dimension, Budget), Statutory masters (GST registration, HSN/SAC
// and GST rates, TDS nature of payment, TCS nature of goods), Statutory details (Company GST, TDS, TCS, PAN) and Change company
// (shell/model.js GA_MASTER_SECTIONS). Typing narrows it; Up/Down and Enter open the one lit.
//
//   <MasterList mode="create" book={book} can={can} onClose={…} />          (the shell opens it: C and A on the Gateway, Alt+G entries)
//   <MasterList mode="alter" preset="ledger" … />                           straight to one master
//
// Enter on Ledger or Group opens the form in its own dialog (S1's LedgerForm and GroupForm, found at build time; Alter first lists the
// book's ledgers or groups to choose from, by name). Every other master is kept on a screen of its own (Setup, Planning, Compliance),
// which opens with the list closed: the page keeps its place and Esc comes back. Cancel on a form returns to the list, as Tally's does;
// a save closes everything. Masters a login may not create are not offered.
import { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import { api } from '../../../api.js';
import Modal from './GaDialog.jsx';
import { Kbd } from './GaMenu.jsx';
import { useGaShell } from './context.js';
import { GA_MASTER_SECTIONS, gaFuzzyScore, gaMasterSections } from './model.js';
import { gaKeyLabel } from '../../../lib/general-accounting/keymatch.js';

// S1's forms, found at build time: a copy without them still builds, and says the form is not here.
const FORMS = import.meta.glob('../{LedgerForm,GroupForm}.jsx');
const LedgerForm = FORMS['../LedgerForm.jsx'] ? lazy(FORMS['../LedgerForm.jsx']) : null;
const GroupForm = FORMS['../GroupForm.jsx'] ? lazy(FORMS['../GroupForm.jsx']) : null;

const TITLES = { create: 'Create', alter: 'Alter' };
const findItem = id => GA_MASTER_SECTIONS.flatMap(s => s.items).find(it => it.id === id) ?? null;

export default function MasterList({ mode = 'create', preset = null, book, can, onClose }) {
  const shell = useGaShell();
  const [stage, setStage] = useState({ step: 'list' });   // { step: 'list' } | { step: 'pick', item } | { step: 'form', item, record }
  const [filter, setFilter] = useState('');
  const [lit, setLit] = useState(0);
  const [groups, setGroups] = useState(null);
  const [ledgers, setLedgers] = useState(null);
  const [failed, setFailed] = useState(false);

  const loadGroups = () => api.get(`/general-accounting/books/${book.id}/groups`).then(a => { setGroups(a.groups); return a.groups; });
  const loadLedgers = () => api.get(`/general-accounting/books/${book.id}/ledgers?include_inactive=1`).then(a => { setLedgers(a.ledgers); return a.ledgers; });

  // What Enter on a master does.
  const choose = item => {
    if (!item) return;
    if (item.run) { onClose(); setTimeout(() => shell.run(item.run), 0); return; }
    if (item.to != null && !item.form) { onClose(); shell.open(item.to); return; }
    setFailed(false);
    const needs = [groups ? Promise.resolve(groups) : loadGroups()];
    if (mode === 'alter' && item.pick === 'ledgers') needs.push(ledgers ? Promise.resolve(ledgers) : loadLedgers());
    Promise.all(needs).then(() => {
      setFilter('');
      setLit(0);
      setStage(mode === 'alter' ? { step: 'pick', item } : { step: 'form', item, record: null });
    }, () => setFailed(true));
  };

  useEffect(() => {
    if (preset) choose(findItem(preset));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── the rows of the stage on screen
  const rows = useMemo(() => {
    if (stage.step === 'list') return gaMasterSections(filter, { can }).flatMap(s => s.items.map(it => ({ section: s.label, item: it, label: it.label, hint: it.hint, key: it.key })));
    if (stage.step === 'pick') {
      const source = stage.item.pick === 'ledgers'
        ? (ledgers ?? []).map(l => ({ section: l.group_name, record: l, label: l.name, hint: [l.code, l.active ? null : 'switched off'].filter(Boolean).join(' · ') }))
        : (groups ?? []).filter(g => !g.is_system).map(g => ({ section: 'Groups', record: g, label: g.name, hint: g.nature }));
      if (!filter.trim()) return source;
      return source.map(r => ({ r, s: Math.max(gaFuzzyScore(filter, r.label), gaFuzzyScore(filter, r.hint) - 150) }))
        .filter(x => x.s >= 0).sort((a, b) => b.s - a.s).slice(0, 60).map(x => x.r);
    }
    return [];
  }, [stage, filter, can, ledgers, groups]);
  const at = Math.min(lit, Math.max(0, rows.length - 1));

  const enter = row => {
    if (!row) return;
    if (stage.step === 'list') choose(row.item);
    else if (stage.step === 'pick') setStage({ step: 'form', item: stage.item, record: row.record });
  };
  const onKeyDown = e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setLit(i => Math.min(rows.length - 1, i + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setLit(i => Math.max(0, i - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); enter(rows[at]); }
  };
  const backToList = () => { setFilter(''); setLit(0); setStage({ step: 'list' }); };

  // ── a form
  if (stage.step === 'form') {
    const done = async () => { onClose(); };
    const Form = stage.item.form === 'ledger' ? LedgerForm : GroupForm;
    if (!Form) {
      return (
        <Modal open onClose={backToList} title={`${TITLES[mode]} · ${stage.item.label}`}>
          <p className="text-sm text-[#6E6E73]">This form is coming in this build. The {stage.item.label.toLowerCase()}s are kept under Setup › Chart of Accounts.</p>
        </Modal>
      );
    }
    return (
      <Suspense fallback={null}>
        {stage.item.form === 'ledger'
          ? <Form book={book} groups={groups ?? []} ledger={stage.record} isAdmin={can('admin')} onClose={backToList} onSaved={done} onFailed={loadGroups} />
          : <Form book={book} groups={groups ?? []} group={stage.record} onClose={backToList} onSaved={done} onFailed={loadGroups} />}
      </Suspense>
    );
  }

  // ── the list, or the records to alter
  const picking = stage.step === 'pick';
  let lastSection = null;
  return (
    <Modal open wide onClose={picking ? backToList : onClose}
      title={picking ? `${TITLES[mode]} · ${stage.item.label} · ${book.name}` : `${TITLES[mode]} · ${book.name}`}>
      <input autoFocus value={filter} maxLength={80} onChange={e => { setFilter(e.target.value); setLit(0); }} onKeyDown={onKeyDown}
        placeholder={picking ? `Type to find the ${stage.item.label.toLowerCase()}…` : 'Type to find a master…'} aria-label="Filter"
        className="h-11 w-full rounded-2xl border border-[#1D1D1F]/[0.10] bg-white/80 px-4 text-[15px] outline-none placeholder:text-[#A1A1A6] focus:border-[#0064D2]/50 focus:ring-4 focus:ring-[#0064D2]/10" />
      <div role="listbox" aria-label={picking ? stage.item.label : 'Masters'} className="mt-3 max-h-[56vh] overflow-y-auto">
        {rows.map((row, index) => {
          const heading = row.section !== lastSection ? row.section : null;
          lastSection = row.section;
          const on = index === at;
          return (
            <div key={`${row.section}:${row.label}:${index}`}>
              {heading && <div className="mt-2 px-3 pb-1 text-[10px] font-bold uppercase tracking-[0.12em] text-[#86868B]">{heading}</div>}
              <button type="button" role="option" aria-selected={on} onMouseEnter={() => setLit(index)} onClick={() => enter(row)}
                className={`flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm ${on ? 'bg-[#E1EFFF] shadow-[inset_0_0_0_1px_rgba(0,100,210,0.18)]' : 'hover:bg-[#1D1D1F]/[0.04]'}`}>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-semibold text-[#1D1D1F]">{row.label}</span>
                  {row.hint && <span className="block truncate text-xs text-[#6E6E73]">{row.hint}</span>}
                </span>
                {row.key && <Kbd>{gaKeyLabel(row.key)}</Kbd>}
              </button>
            </div>
          );
        })}
        {!rows.length && <p className="px-3 py-6 text-center text-sm text-[#6E6E73]">{picking && !(stage.item.pick === 'ledgers' ? ledgers : groups) ? 'Loading…' : 'Nothing matches.'}</p>}
        {failed && <p className="px-3 pt-2 text-xs text-[#B81F16]">The book's chart couldn't be loaded. Try again.</p>}
      </div>
      <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 border-t border-[#1D1D1F]/[0.06] pt-3 text-xs text-[#6E6E73]">
        <span><Kbd>↑</Kbd> <Kbd>↓</Kbd> move</span><span><Kbd>Enter</Kbd> open</span><span><Kbd>Esc</Kbd> {picking ? 'back to the list' : 'close'}</span>
      </div>
    </Modal>
  );
}
