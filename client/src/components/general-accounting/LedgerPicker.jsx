// LedgerPicker: a book's ledgers in the shared searchable Select (spec §10).
//
//   <LedgerPicker bookId={book.id} value={ledgerId} onChange={(id, ledger) => ...} />
//
// Types to search: the name, the code and the group all find a ledger ("rent", "RM-04", "debtors"). Each option shows its group as
// a hint, so two ledgers of one name in two groups can be told apart. `onChange` is given the ledger's id (null when it is cleared)
// and, as a second argument, the ledger itself: the entry form reads `is_party` off it to know which lines take bill details.
//
// Only active ledgers are offered. A ledger that has been switched off since a draft was saved is still SHOWN, as the picker's
// current value (marked "switched off"), so the line is not mistaken for one with no ledger; it cannot be picked again.
// `manualOnly` leaves out the ledgers kept for system entries, which a typed voucher is refused (the voucher form sets it).
//
// The ledgers come from GET /general-accounting/books/:id/ledgers. A page that holds several pickers (the entry form has one per line) reads
// them once with useBookLedgers and hands the list to each picker through `ledgers` (null while they load: still handed, so the
// pickers wait for it and do not each go and ask), so a voucher of ten lines asks once. A picker given nothing asks for itself.
//
// Alt+C (Tally's "create a master on the fly", master design §5; the Planning slice's): with `canCreate` (the login holds the `ledger`
// capability on the book) and the keyboard in this picker, Alt+C opens a small form (planning/CreateLedgerModal: name, group, and a party's
// GST details) and the ledger it makes is picked here at once. `onCreated(ledger)` lets the page that handed the list add it (useBookLedgers'
// `add`), so every other picker of the form offers it too, before the list is read again. The key is bound only while this picker has
// the keyboard, so on a form with ten pickers one Alt+C opens one form. What was typed in the picker, when it names no ledger yet, is
// where the form's name starts ("Gamma Sto", nothing found, Alt+C). Esc in the form comes back to the picker.
// A page that keeps its own keys (the voucher form) passes `onCreate(name)` and opens the form itself, so it knows a dialog is up over
// it and its keys stand back; the picker then only hands it the typed name.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api.js';
import { Select } from '../ui.jsx';
import CreateLedgerModal from './planning/CreateLedgerModal.jsx';
import { useGaHotkeys } from '../../lib/general-accounting/hotkeys.js';

// The book's ledgers, switched-off ones included (the picker decides what to offer): { ledgers, failed, reload }.
// `ledgers` is null while they load. A read that fails leaves an empty list and `failed`: api.js has already said why when the
// server answered, and a dropped connection is `failed` and nothing more. `skip` is for a picker that was handed its list.
export function useBookLedgers(bookId, { skip = false } = {}) {
  const [state, setState] = useState({ ledgers: null, failed: false });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (skip) return undefined;
    let live = true;
    setState({ ledgers: null, failed: false });
    api.get(`/general-accounting/books/${bookId}/ledgers?include_inactive=1`)
      .then(answer => { if (live) setState({ ledgers: answer.ledgers, failed: false }); })
      .catch(() => { if (live) setState({ ledgers: [], failed: true }); });
    return () => { live = false; };
  }, [bookId, skip, attempt]);
  const reload = useCallback(() => setAttempt(n => n + 1), []);
  // A ledger made on the fly, added to the list at once (its next read brings it anyway, with the server's own flags).
  const add = useCallback(ledger => setState(s => (s.ledgers && ledger && !s.ledgers.some(l => l.id === ledger.id)
    ? { ...s, ledgers: [...s.ledgers, ledger].sort((a, b) => String(a.name).localeCompare(String(b.name))) } : s)), []);
  return { ...state, reload, add };
}

export default function LedgerPicker({
  bookId, value, onChange, ledgers: given, manualOnly = false, disabled = false, placeholder = 'Choose a ledger…', canCreate = false, onCreated,
  onCreate, ...rest
}) {
  const handed = given !== undefined;
  const own = useBookLedgers(bookId, { skip: handed });
  const ledgers = handed ? given : own.ledgers;
  const wrap = useRef(null);
  const [creating, setCreating] = useState(null);       // the name this picker's own create form starts from, while it is open
  // The Select is drawn afresh (`round`) when Alt+C opens the form. That shuts its open list, which would otherwise stay drawn over
  // the form (a picker's list sits above every dialog) and keep the form's Esc for itself.
  const [round, setRound] = useState(0);
  const field = () => wrap.current?.querySelector('input:not([type="hidden"])') ?? null;
  const typedName = () => {
    const text = String(field()?.value ?? '').trim();
    return (ledgers ?? []).some(l => String(l.name).trim().toLowerCase() === text.toLowerCase()) ? '' : text;
  };
  const startCreate = () => {
    const name = typedName();
    setRound(n => n + 1);
    if (onCreate) onCreate(name); else setCreating(name);
  };
  useGaHotkeys([{
    key: 'Alt+C', label: 'Create a ledger', inInputs: true, run: startCreate,
    when: () => canCreate && !disabled && creating == null && Boolean(wrap.current?.contains(document.activeElement)),
  }], { scope: 'Ledger picker', enabled: canCreate });
  const made = ledger => {
    setCreating(null);
    if (handed) onCreated?.(ledger); else own.add(ledger);
    onChange?.(ledger.id, ledger);
  };
  const dropped = () => {
    setCreating(null);
    window.setTimeout(() => field()?.focus(), 0);
  };

  // `search` is what the Select matches a typed word against (the options form of <option data-search>): name, code and group.
  const options = useMemo(() => (ledgers ?? [])
    .filter(l => (l.active && (!manualOnly || l.manual_entry)) || String(l.id) === String(value))
    .map(l => ({
      value: l.id,
      label: l.active ? l.name : `${l.name} (switched off)`,
      search: [l.name, l.code, l.group_name].filter(Boolean).join(' '),
      group: l.group_name,
      disabled: !l.active || (manualOnly && !l.manual_entry),
    })), [ledgers, manualOnly, value]);

  const choose = e => {
    const raw = e.target.value;
    const id = raw === '' || raw == null ? null : Number(raw);
    onChange?.(id, id == null ? null : (ledgers ?? []).find(l => l.id === id) ?? null);
  };

  return (
    <div ref={wrap}>
    <Select
      key={round}
      options={options}
      value={value ?? ''}
      onChange={choose}
      disabled={disabled || ledgers == null}
      placeholder={ledgers == null ? 'Loading ledgers…' : placeholder}
      renderOption={item => (
        <span className="flex min-w-0 items-baseline justify-between gap-3">
          <span className="min-w-0 truncate font-medium">{item.label}</span>
          <span className="shrink-0 text-[11px] font-normal text-slate-400">{item.group}</span>
        </span>
      )}
      {...rest}
    />
    {creating != null && <CreateLedgerModal bookId={bookId} name={creating} onClose={dropped} onCreated={made} />}
    </div>
  );
}
