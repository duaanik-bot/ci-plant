// VoucherForm: type a voucher, or edit a draft (spec §10). It opens inside the shared Modal.
//
//   <VoucherForm book={book} type="journal" onClose={...} onSaved={voucher => ...} />          a new voucher
//   <VoucherForm book={book} type={v.voucher_type} voucher={{ ...v, lines }} ... />            a draft being edited
//
// `voucher` is the voucher view's voucher with its `lines` beside it. The form has two ways out, and both save a DRAFT first:
//   Keep as draft   the draft is made (POST /general-accounting/vouchers) or edited (PUT /general-accounting/vouchers/:id); it waits in Drafts.
//   Save            the same, then POST /general-accounting/vouchers/:id/submit: it posts at once, or goes to an Approver, as the book's
//                   rules say. The server's refusal of the submit (it does not balance, a journal on a bank ledger, a locked
//                   month) leaves the draft saved and the form open, with the server's sentence in the toast; the next
//                   Save edits that same draft and tries again.
//
// WHICH writes a save makes, and in what order, is voucher.js' (gaRunSave, ruling R55); this form supplies the sending. The save key
// (client_key) is made once per opened form and rides on every POST of it, never on a PUT. The server answers a repeat of a key with
// the draft the first POST made, edits unapplied, so when a POST has gone out and its answer never came, the next save POSTs again
// only to learn the draft's id and then PUTs what is on screen to it, before anything is submitted or reported kept.
//
// A refusal is a 4xx with { code, error, field }: api.js has already put the sentence in the toast, and the form stays open. When
// `field` names a cell it is shown under that cell as well (the server counts the lines it was SENT, so the form maps the
// numbers back through gaSentRows). A write that got no answer at all is said by useNoAnswer, and the notice at the foot of the form
// says it MAY have gone through and points to the Day Book: never "not submitted" for a submit whose answer was merely lost.
// Dr and Cr are typed as text and read on every keystroke, tidied and checked when the cell is left (voucher.js); a cell that cannot
// be read stops the save and says why under itself.
//
// The Planning slice's (design 2026-11-20 §8.1; master design §8 item 4 and rows B26–28, B59):
//   • Tally's screen and nothing more: the type and the number (given when it posts), the date with its weekday (F2 goes to it), each
//     line's ledger with its current balance as at the voucher's date (Tally's Cur Bal), the amounts, the narration.
//   • Dimensions on every line (planning/DimsPicker): a line starts with its ledger's default dimensions as the ledger is picked, and a
//     dimension its ledger's nature asks for is on the Enter walk and, left empty, a warning (the server's `warnings` say the same), never
//     a refusal. The body is voucher.js' gaDraftBody, whose lines carry their dims (gaFormLinesToApi, in planning.js' spelling).
//   • Memorandum (Ctrl+F10) and optional (Ctrl+L) vouchers, and a journal's auto-reverse day: kept on the draft through
//     PUT /general-accounting/vouchers/:id/planning after the draft is written and before anything is submitted. A memorandum or optional
//     voucher is kept, never submitted (the database refuses it too): Save keeps it, and Convert to regular is on the Memo & reversing
//     tab of Planning.
//   • Alt+C on a ledger makes a ledger on the fly (LedgerPicker); the rail's "Create a ledger" does it for the line last in hand.
//   • Alt+R puts in the narration of the last voucher with this voucher's party (its first party line), Ctrl+R that of the last of its
//     type (GET …/last-narration): Tally's repeat narration.
//   • Every key is on screen (the shell's KeyBar and ActionRail: a bar of the verbs, a rail of the other actions), each a button as well.
//
// Keyboard (gaVoucherKey): Enter moves to the next field and Shift+Enter to the one before; Enter on the last field of the last
// line while the voucher does not balance adds a line already holding what balances it; Ctrl or Cmd with Enter saves, and so does
// Ctrl+A (Tally's Accept). Enter on the ledger picker with its list open chooses (the picker takes that key itself), and the form
// moves on to the amount.
//
// Esc or a click outside asks first when something has been typed: a Select inside a dialog lets its Esc through to the dialog,
// and a voucher half keyed in is not worth losing to a stray key.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { api } from '../../api.js';
import { Button, ConfirmDialog, Field, Input, Textarea, useToast } from '../ui.jsx';
import Modal from './shell/GaDialog.jsx';
import { storage } from '../../lib/safeStorage.js';
import { gaFormatINR } from '../../lib/general-accounting/money.js';
import { gaCan } from '../../lib/general-accounting/caps.js';
import { useGaHotkeys } from '../../lib/general-accounting/hotkeys.js';
import { useGaPeriod } from '../../lib/general-accounting/period.js';
import {
  gaAmountText, gaBalancingLine, gaBlankLine, gaDifference, gaDraftBody, gaFieldTarget, gaLineFromApi, gaNewSaveKey,
  gaPickDate, gaRunSave, gaSaveNotice, gaSentRows, gaSettleAmounts, gaTypeLabel, gaVoucherKey,
} from '../../lib/general-accounting/voucher.js';
import {
  gaBalanceText, gaDayWithWeekday, gaDimsAsked, gaDimsForApi, gaDimsMissing, gaWithDefaultDims,
} from '../../lib/general-accounting/planning.js';
import { useBookLedgers } from './LedgerPicker.jsx';
import LineRow, { LINE_GRID, cellProblem, redRing } from './LineRow.jsx';
import useNoAnswer from './useNoAnswer.js';
import CreateLedgerModal from './planning/CreateLedgerModal.jsx';
import ActionRail from './shell/ActionRail.jsx';
import KeyBar from './shell/KeyBar.jsx';
import useVoucherAids from './planning/useVoucherAids.js';

// The date a person last saved a voucher on is kept, so a day's vouchers do not each start at today.
const LAST_DATE = 'ga_last_date';

// A form line is voucher.js' line with a React key of its own, its dimensions, and the server's complaints about its cells ({ column: sentence }).
let keySeed = 0;
const withKey = line => ({ key: ++keySeed, server: {}, dims: {}, ...line });
const startLines = voucher => {
  const lines = (voucher?.lines ?? []).map(line => withKey(gaLineFromApi(line)));
  while (lines.length < 2) lines.push(withKey(gaBlankLine()));
  return lines;
};

// What the screen holds, as one string: how the form tells whether anything has been typed since the server last took it.
const screenKey = ({ date, narration, reference, lines, entryClass, reverseOn }) => JSON.stringify([date, narration, reference, entryClass, reverseOn,
  lines.map(l => [l.ledger_id, l.debit_text, l.credit_text, l.narration, l.bill_ref, l.bill_date, l.due_date, gaDimsForApi(l.dims)])]);

// The server names a column of a line; the form names the cell that draws it.
const CELL_OF = { ledger_id: 'ledger', debit_paise: 'debit', credit_paise: 'credit', narration: 'narration', bill_ref: 'bill_ref', bill_date: 'bill_date', due_date: 'due_date' };
const COLUMN_OF = Object.fromEntries(Object.entries(CELL_OF).map(([column, cell]) => [cell, column]));

// A picker's list is open (its Esc is the picker's: it shuts the list).
const listOpen = () => Boolean(document.querySelector('[data-ci-overlay].glass'));

const CLASS_NOTE = {
  memo: 'Memorandum voucher: a note in voucher form. It never goes into the books unless it is converted to a regular one.',
  optional: 'Optional voucher: kept out of the books until it is made regular.',
};

export default function VoucherForm({ book, type, voucher, onClose, onSaved, onDone }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const period = useGaPeriod();
  const editing = Boolean(voucher);
  const { ledgers, failed: ledgersFailed, reload: reloadLedgers, add: addLedger } = useBookLedgers(book.id);
  const ledgerById = useMemo(() => new Map((ledgers ?? []).map(l => [l.id, l])), [ledgers]);
  const mayCreateLedger = gaCan(book.roles, 'ledger');
  // The shell may hand onDone (master design §6's forms) in place of onClose: it is told the voucher saved, or null for none.
  const close = () => { if (onDone) onDone(null); else onClose?.(); };

  const [date, setDate] = useState(() => (editing ? voucher.voucher_date : gaPickDate(storage.getItem(LAST_DATE), period.date)));
  const [narration, setNarration] = useState(voucher?.narration ?? '');
  const [reference, setReference] = useState(voucher?.reference ?? '');
  const [lines, setLines] = useState(() => startLines(voucher));
  const [problems, setProblems] = useState({});          // the server's complaints about the voucher's own fields
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const [asking, setAsking] = useState(false);           // "lose what you typed?" is on screen
  // The create-a-ledger form, while it is up: { key: the line its ledger goes to, name: where the name starts, from: the field to go back to }.
  const [creatingFor, setCreatingFor] = useState(null);

  const aids = useVoucherAids(book.id, { date, voucherId: voucher?.id ?? null });
  const [entryClass, setEntryClass] = useState('regular');
  const [reverseOn, setReverseOn] = useState('');
  const [reverseShown, setReverseShown] = useState(false);   // the auto-reverse day is folded away until asked for, or set
  // What the server holds of the draft's planning flags: set when they arrive (a draft) and after every PUT that took.
  const planningKnown = useRef(null);
  useEffect(() => {
    if (!aids.planning || planningKnown.current) return;
    planningKnown.current = { entry_class: aids.planning.entry_class, auto_reverse_on: aids.planning.auto_reverse_on ?? null };
    setEntryClass(aids.planning.entry_class);
    setReverseOn(aids.planning.auto_reverse_on ?? '');
    if (aids.planning.auto_reverse_on) setReverseShown(true);
    cleanAs.current = null;
  }, [aids.planning]);
  const flagsReady = Boolean(aids.planning) && !aids.planning.failed;

  const savingRef = useRef(false);
  const saveKey = useRef(null);
  if (saveKey.current === null) saveKey.current = gaNewSaveKey();
  // What the form knows of the server's side: the draft it holds for this form, and whether a POST of this form's key is out there.
  const writes = useRef({ savedId: voucher?.id ?? null, keySent: false });
  const linesRef = useRef(lines);
  linesRef.current = lines;
  const bodyRef = useRef(null);
  const pendingFocus = useRef({ cell: 'date' });     // the form opens on its date
  const lastLine = useRef(null);                     // the line whose ledger was last in hand, for the rail's "Create a ledger"

  const difference = gaDifference(lines);
  const totalDebit = lines.reduce((sum, line) => sum + line.debit_paise, 0);
  const totalCredit = lines.reduce((sum, line) => sum + line.credit_paise, 0);
  const sent = gaSentRows(lines);
  const reverses = type === 'journal' && entryClass === 'regular';

  // Whether anything has been typed since the form opened, or since the last time the server took what is on screen.
  const cleanAs = useRef(null);
  const screenNow = screenKey({ date, narration, reference, lines, entryClass, reverseOn });
  if (cleanAs.current === null) cleanAs.current = screenNow;
  const dirty = screenNow !== cleanAs.current;

  // ── Focus ────────────────────────────────────────────────────────────────────────────────
  const flowFields = () => Array.from(bodyRef.current?.querySelectorAll('[data-ga-field]') ?? []).filter(el => !el.disabled);
  const focusEl = el => {
    if (!el) return;
    el.focus();
    if (el.tagName === 'INPUT' && el.type !== 'date' && typeof el.select === 'function') el.select();
  };
  const focusCell = (key, cell) => focusEl(bodyRef.current?.querySelector(`[data-ga-line="${key}"][data-ga-cell="${cell}"]`));
  // A cell is asked for in an event handler and focused once the render that follows has drawn it; { after } is the field after a cell.
  useEffect(() => {
    const wanted = pendingFocus.current;
    if (!wanted) return;
    pendingFocus.current = null;
    if (wanted.cell === 'date') focusEl(bodyRef.current?.querySelector('[data-ga-cell="date"]'));
    else if (wanted.after) {
      // The field after a cell, by its place on the page: the cell itself may have just left the walk (a dimension, once filled).
      const from = bodyRef.current?.querySelector(`[data-ga-line="${wanted.after.key}"][data-ga-cell="${wanted.after.cell}"]`);
      const next = from && flowFields().find(el => el !== from && (from.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
      if (next) focusEl(next);
    } else focusCell(wanted.key, wanted.cell);
  });
  const focusDate = () => focusEl(bodyRef.current?.querySelector('[data-ga-cell="date"]'));

  // ── Editing lines ────────────────────────────────────────────────────────────────────────
  const edit = (key, cell, change) => setLines(ls => ls.map(l => {
    if (l.key !== key) return l;
    const next = typeof change === 'function' ? change(l) : { ...l, ...change };
    // what the server said about this cell is out of date the moment it is edited
    const server = { ...next.server };
    delete server[COLUMN_OF[cell]];
    return { ...next, server };
  }));
  // Leaving an amount cell tidies its text or marks it unreadable. It says nothing new about what the SERVER said of the cell.
  const settleLine = key => setLines(ls => ls.map(l => (l.key === key ? { ...l, ...gaSettleAmounts(l) } : l)));
  const pickLedger = (key, id, ledger) => {
    lastLine.current = key;
    const defaults = id == null ? null : aids.masters.get(id)?.default_dims;
    edit(key, 'ledger', l => ({
      ...l, ledger_id: id,
      // bill details belong to a party's ledger; the server refuses them on any other
      ...(ledger?.is_party ? {} : { bill_ref: '', bill_date: '', due_date: '' }),
      // the line starts with the ledger's default dimensions, keeping any it already carries
      dims: gaWithDefaultDims(l.dims, defaults, aids.dimensions),
    }));
    if (id != null) {
      const line = linesRef.current.find(l => l.key === key);
      pendingFocus.current = { key, cell: line?.credit_paise > 0 ? 'credit' : 'debit' };
    }
  };
  const pickDims = (key, dims, dimensionId) => {
    edit(key, 'dims', { dims });
    if (dimensionId != null && Object.prototype.hasOwnProperty.call(dims, String(dimensionId))) {
      pendingFocus.current = { after: { key, cell: `dim-${dimensionId}` } };
    }
  };
  const addLine = balanced => {
    const row = withKey(gaBlankLine());
    const fill = balanced ? gaBalancingLine(linesRef.current) : null;
    if (fill) {
      Object.assign(row, {
        debit_paise: fill.debit_paise, credit_paise: fill.credit_paise,
        debit_text: gaAmountText(fill.debit_paise), credit_text: gaAmountText(fill.credit_paise),
      });
    }
    pendingFocus.current = { key: row.key, cell: 'ledger' };
    setLines(ls => [...ls, row]);
  };
  const removeLine = key => setLines(ls => (ls.length > 1 ? ls.filter(l => l.key !== key) : ls));
  const ledgerMade = ledger => { addLedger(ledger); };

  // ── Keys ─────────────────────────────────────────────────────────────────────────────────
  const onKeyDown = e => {
    if (e.key === 'Escape') {
      // Esc shuts a picker's open list, and the dialog's own Esc listener (on window) would close the voucher under it with the
      // same key press. While a list is open that press is the picker's alone.
      if (document.querySelector('[data-ci-overlay].glass')) e.stopPropagation();
      return;
    }
    if (e.defaultPrevented || e.nativeEvent?.isComposing) return;     // the picker took this Enter to choose a ledger
    const fields = flowFields();
    const lineFields = fields.filter(el => el.hasAttribute('data-ga-line'));
    const action = gaVoucherKey(e, {
      atLastField: lineFields.length > 0 && lineFields[lineFields.length - 1] === e.target, difference,
    });
    if (!action) return;
    if (action === 'save') { e.preventDefault(); save(true); return; }
    const at = fields.indexOf(e.target);
    if (at < 0 || e.target.tagName === 'TEXTAREA') return;            // Enter in the narration is a new line
    e.preventDefault();
    if (action === 'add-line') addLine(true);
    else focusEl(fields[at + (action === 'next' ? 1 : -1)]);
  };

  // Tally's repeat narration: Alt+R the last voucher with this voucher's party (its first party line; else its first ledger), Ctrl+R the
  // last voucher of this type.
  const recall = async by => {
    const party = linesRef.current.find(l => l.ledger_id != null && ledgerById.get(l.ledger_id)?.is_party) ?? linesRef.current.find(l => l.ledger_id != null);
    if (by === 'ledger' && !party) { toast.info?.('Pick a ledger first: Alt+R repeats the narration of its last voucher.'); return; }
    const query = by === 'ledger' ? `ledger=${party.ledger_id}` : `type=${type}`;
    try {
      const found = await api.get(`/general-accounting/books/${book.id}/last-narration?${query}`);
      if (!found.narration) { toast.info?.(by === 'ledger' ? 'No earlier voucher of this ledger has a narration.' : `No earlier ${gaTypeLabel(type).toLowerCase()} has a narration.`); return; }
      setNarration(found.narration);
      setProblems(p => ({ ...p, narration: '' }));
      bodyRef.current?.querySelector('[data-ga-cell="narration"]')?.focus();
    } catch (e) { noAnswer(e); }
  };
  const toggleClass = cls => { if (flagsReady) setEntryClass(c => (c === cls ? 'regular' : cls)); };
  const createFromRail = () => {
    const key = lastLine.current ?? linesRef.current.find(l => l.ledger_id == null)?.key ?? linesRef.current[0]?.key;
    if (key != null) setCreatingFor({ key, name: '', from: document.activeElement });
  };
  // Alt+C in a line's picker: the form opens over the voucher, starting from what was typed there; shut, it goes back to that picker.
  const createFromPicker = (key, name) => setCreatingFor({ key, name, from: null });
  const stopCreating = () => {
    const was = creatingFor;
    setCreatingFor(null);
    if (was?.from?.isConnected && was.from !== document.body) window.setTimeout(() => was.from.focus(), 0);
    else if (was) pendingFocus.current = { key: was.key, cell: 'ledger' };
  };
  // While a dialog is up over the voucher (the create-a-ledger form, "close without saving?"), the voucher's own keys stand back.
  const free = () => !asking && creatingFor == null;
  // The line whose cell has the keyboard (its cells carry data-ga-line), for Ctrl+D; null when the focus is not on a line.
  const lineInFocus = () => {
    const at = document.activeElement?.closest?.('[data-ga-line]');
    const key = at?.getAttribute('data-ga-line');
    return key == null ? null : linesRef.current.find(l => String(l.key) === key)?.key ?? null;
  };
  // Tally's Ctrl+D: the line goes, and the keyboard moves to the ledger of the line now in its place (or of the one above it).
  const removeFocusedLine = () => {
    const key = lineInFocus();
    const all = linesRef.current;
    const at = all.findIndex(l => l.key === key);
    if (at < 0 || all.length <= 1) return;
    const next = all[at + 1] ?? all[at - 1];
    removeLine(key);
    pendingFocus.current = { key: next.key, cell: 'ledger' };
  };
  const inLedgerPicker = () => Boolean(document.activeElement?.closest?.('[data-ga-cell="ledger"]') || document.activeElement?.getAttribute?.('data-ga-cell') === 'ledger');

  const keys = [
    { key: 'Ctrl+A', label: 'Accept', bar: true, inInputs: true, when: () => free() && !saving, run: () => { save(true); } },
    { key: 'Esc', label: 'Quit', bar: true, inInputs: true, when: () => free() && !listOpen(), run: () => requestClose() },
    { key: 'F2', label: 'Date', rail: true, inInputs: true, when: free, run: focusDate },
    mayCreateLedger && { key: 'Alt+C', label: 'Create a ledger', rail: true, inInputs: true, when: () => free() && !inLedgerPicker(), run: createFromRail },
    { key: 'Ctrl+L', label: 'Optional', rail: true, inInputs: true, active: entryClass === 'optional', when: () => free() && flagsReady, run: () => toggleClass('optional'),
      hint: 'Kept out of the books until it is made regular' },
    { key: 'Ctrl+F10', label: 'Memorandum', rail: true, inInputs: true, active: entryClass === 'memo', when: () => free() && flagsReady, run: () => toggleClass('memo'),
      hint: 'A note in voucher form: never posts unless converted' },
    reverses && { key: '', label: 'Reverse it on a day', rail: true, active: reverseShown, when: () => free() && flagsReady,
      hint: 'An accrual undone on the 1st, say: the run-due job reverses it that day',
      run: () => { setReverseShown(on => { if (on) setReverseOn(''); return !on; }); } },
    { key: 'Alt+R', label: "Party's narration", rail: true, inInputs: true, when: free, hint: 'The narration of the last voucher with this party', run: () => { recall('ledger'); } },
    { key: 'Ctrl+R', label: "Type's narration", rail: true, inInputs: true, when: free, hint: 'The narration of the last voucher of this type', run: () => { recall('type'); } },
    // Tally's grid keys, not drawn: Ctrl+D removes the line that has the keyboard; Ctrl+Home and Ctrl+End go to the first and last field.
    { key: 'Ctrl+D', label: 'Remove the line', inInputs: true, when: () => free() && lineInFocus() != null && linesRef.current.length > 1, run: removeFocusedLine },
    { key: 'Ctrl+Home', label: 'First field', inInputs: true, when: free, run: () => focusEl(flowFields()[0]) },
    { key: 'Ctrl+End', label: 'Last field', inInputs: true, when: free, run: () => { const all = flowFields(); focusEl(all[all.length - 1]); } },
  ].filter(Boolean);
  useGaHotkeys(keys, { scope: `${gaTypeLabel(type)} entry` });

  // ── Saving ───────────────────────────────────────────────────────────────────────────────
  // The server's sentence is in the toast already. Where it names a cell, the cell shows it too.
  const explain = (e, sentRows, settled) => {
    const target = gaFieldTarget(e?.data?.field, sentRows);
    if (!target) {
      if (e?.data?.field === 'auto_reverse_on' || e?.data?.field === 'entry_class') setProblems(p => ({ ...p, [e.data.field]: e.message }));
      return;
    }
    if (target.name) { setProblems(p => ({ ...p, [target.name]: e.message })); return; }
    const row = settled[target.row];
    const column = target.column && CELL_OF[target.column] ? target.column : 'ledger_id';
    setLines(ls => ls.map(l => (l.key === row.key ? { ...l, server: { ...l.server, [column]: e.message } } : l)));
    pendingFocus.current = { key: row.key, cell: CELL_OF[column] };
  };

  // The draft's planning flags to the server, after the draft is written and before anything is submitted, when they are not what it holds.
  const syncPlanning = async id => {
    if (!flagsReady) return;
    const want = { entry_class: entryClass, auto_reverse_on: reverses && reverseOn ? reverseOn : null };
    const have = planningKnown.current ?? { entry_class: 'regular', auto_reverse_on: null };
    if (have.entry_class === want.entry_class && (have.auto_reverse_on ?? null) === want.auto_reverse_on) return;
    await api.put(`/general-accounting/vouchers/${id}/planning`, want);
    planningKnown.current = want;
  };

  async function save(thenSubmit) {
    if (savingRef.current) return;
    // A memorandum or optional voucher is kept, never submitted: it goes into the books only once it is converted to a regular one.
    if (entryClass !== 'regular') thenSubmit = false;
    setProblems({});
    setNotice('');
    // Every cell is read again from its text: a figure typed a moment ago has not been left yet, and one that cannot be read
    // must stop the save here, under its own cell, rather than go as nothing. What the server said about a cell last time is no
    // longer true of this attempt; it will say again if it is.
    const settled = lines.map(line => ({ ...line, ...gaSettleAmounts(line), server: {} }));
    setLines(settled);
    const bad = settled.find(line => line.debit_error || line.credit_error);
    if (bad) { pendingFocus.current = { key: bad.key, cell: bad.debit_error ? 'debit' : 'credit' }; return; }

    savingRef.current = true;
    setSaving(true);
    const sentRows = gaSentRows(settled);
    const screen = { date, narration, reference, lines: settled };
    try {
      const run = await gaRunSave({
        state: writes.current,
        thenSubmit,
        send: async (step, known) => {
          if (step === 'submit') return (await api.post(`/general-accounting/vouchers/${known.savedId}/submit`)).voucher;
          const draft = step === 'post'
            ? (await api.post('/general-accounting/vouchers', gaDraftBody(screen, { bookId: book.id, type, clientKey: saveKey.current }))).voucher
            : (await api.put(`/general-accounting/vouchers/${known.savedId}`, gaDraftBody(screen))).voucher;
          await syncPlanning(draft.id);
          // The server now holds what is on screen: after a PUT, or after the POST that made the draft. A POST that only replayed an
          // earlier one handed back THAT draft, and the PUT after it is what puts the screen into it.
          if (step === 'put' || !known.keySent) {
            storage.setItem(LAST_DATE, date);
            cleanAs.current = screenKey({ ...screen, entryClass, reverseOn });
          }
          return draft;
        },
      });
      writes.current = run.state;
      if (run.ok) {
        toast.success(!thenSubmit ? (entryClass === 'memo' ? 'Memorandum voucher kept' : entryClass === 'optional' ? 'Optional voucher kept' : 'Draft kept')
          : run.voucher.status === 'posted' ? `Posted ${run.voucher.number}` : 'Sent for approval');
        onSaved?.(run.voucher);
        if (onDone) onDone(run.voucher); else onClose?.();
        return;
      }
      noAnswer(run.error);
      setNotice(gaSaveNotice({ step: run.step, error: run.error, state: run.state }));
      explain(run.error, sentRows, settled);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const requestClose = () => {
    if (asking || saving || creatingFor != null) return;     // a dialog over the voucher has the Esc and the clicks
    if (dirty) setAsking(true); else close();
  };

  // ── What is drawn ────────────────────────────────────────────────────────────────────────
  const title = `${editing ? 'Alter draft' : 'New'} ${gaTypeLabel(type)} voucher · ${book.name}`;
  const balanced = difference === 0;
  const lacking = lines.filter(l => l.ledger_id != null && gaDimsMissing(aids.dimensions, aids.masters.get(l.ledger_id)?.nature, l.dims).length > 0).length;
  const footer = (
    <>
      <span aria-live="polite" title={balanced ? 'Debits and credits agree' : difference > 0 ? 'Debits are ahead of credits' : 'Credits are ahead of debits'}
        className={`mr-auto self-center text-sm font-semibold tabular-nums ${balanced ? 'text-emerald-600' : 'text-red-600'}`}>
        Difference {gaFormatINR(difference, { drcr: true })}
      </span>
      <Button variant="secondary" onClick={requestClose} disabled={saving}>Cancel</Button>
      <Button variant="secondary" onClick={() => save(false)} disabled={saving}>Keep as draft</Button>
      <Button onClick={() => save(true)} disabled={saving || (editing && !aids.planning)}>{entryClass === 'regular' ? 'Save' : 'Keep it'}</Button>
    </>
  );

  return (
    <>
      <Modal open wide onClose={requestClose} title={title} footer={footer}>
        <div data-ci-form ref={bodyRef} onKeyDown={onKeyDown} className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_12.5rem]">
          <div className="min-w-0">
            {voucher?.last_reject_reason && (
              <p className="mb-3 rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-800">
                Sent back{voucher.last_rejected_by ? ` by ${voucher.last_rejected_by}` : ''}: {voucher.last_reject_reason}
              </p>
            )}
            {ledgersFailed && (
              <p className="mb-3 flex items-center gap-3 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-700">
                The ledgers didn't load, so none can be picked.
                <button type="button" onClick={reloadLedgers} className="font-semibold underline">Try again</button>
              </p>
            )}
            {entryClass !== 'regular' && (
              <p className="mb-3 rounded-xl bg-[#E1EFFF]/70 px-3 py-2 text-sm font-medium text-[#0064D2]">{CLASS_NOTE[entryClass]}</p>
            )}
            {aids.planning?.failed && (
              <p className="mb-3 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">
                Whether this draft is memorandum, optional or auto-reversing didn't load, so that is left exactly as it is.
              </p>
            )}

            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <div className="text-[11px] font-bold uppercase tracking-wide text-[#86868B]">{gaTypeLabel(type)}</div>
                <div className="text-sm font-semibold text-[#1D1D1F]">No. {voucher?.number ?? 'given when it posts'}</div>
              </div>
              <div className="flex flex-wrap items-end gap-3">
                {reverses && (reverseShown || reverseOn) && (
                  <Field label="Reverses itself on" hint="The run-due job reverses it that day">
                    <Input type="date" value={reverseOn} min={date} data-ga-cell="auto_reverse_on" className={`w-40 ${redRing(problems.auto_reverse_on)}`}
                      onChange={e => { setReverseOn(e.target.value); setProblems(p => ({ ...p, auto_reverse_on: '' })); }} />
                    {problems.auto_reverse_on && cellProblem(problems.auto_reverse_on)}
                  </Field>
                )}
                <Field label="Date" required>
                  <Input type="date" value={date} data-ga-field="date" data-ga-cell="date" aria-invalid={Boolean(problems.voucher_date)}
                    className={`w-44 ${redRing(problems.voucher_date)}`}
                    onChange={e => { setDate(e.target.value); setProblems(p => ({ ...p, voucher_date: '' })); }} />
                  <span className="mt-0.5 block text-right text-[11px] font-medium text-[#6E6E73]">{gaDayWithWeekday(date)}</span>
                  {problems.voucher_date && cellProblem(problems.voucher_date)}
                </Field>
              </div>
            </div>

            {/* The lines. Rows are numbered the way the server counts them (blank rows are not lines), so "Line 2 needs a
                ledger" in a toast is the second NUMBERED row. */}
            <div className="mt-4">
              <div className={`${LINE_GRID} px-0.5 pb-1 text-[11px] font-bold uppercase tracking-wide text-[#86868B]`}>
                <span className="text-right">#</span>
                <span>Particulars</span>
                <span className="text-right">Debit ₹</span>
                <span className="text-right">Credit ₹</span>
                <span />
              </div>
              {problems.lines && <p className="mb-1 text-xs text-red-600">{problems.lines}</p>}

              <div className="divide-y divide-[#1D1D1F]/[0.06]">
                {lines.map((line, i) => {
                  const number = sent.indexOf(i) + 1;
                  const nature = line.ledger_id != null ? aids.masters.get(line.ledger_id)?.nature : null;
                  return (
                    <LineRow key={line.key} line={line} label={number || i + 1} number={number} ledger={ledgerById.get(line.ledger_id)}
                      ledgers={ledgers} bookId={book.id} canRemove={lines.length > 1}
                      dimensions={aids.dimensions} asked={nature ? new Set(gaDimsAsked(aids.dimensions, nature).map(d => d.id)) : null}
                      balance={line.ledger_id != null ? gaBalanceText(aids.balances[String(line.ledger_id)] ?? 0) : null}
                      canCreateLedger={mayCreateLedger} onLedgerCreated={ledgerMade} onCreateLedger={name => createFromPicker(line.key, name)}
                      onPick={(id, picked) => pickLedger(line.key, id, picked)}
                      onEdit={(cell, change) => edit(line.key, cell, change)}
                      onDims={(dims, dimensionId) => pickDims(line.key, dims, dimensionId)}
                      onSettle={() => settleLine(line.key)}
                      onRemove={() => removeLine(line.key)} />
                  );
                })}
              </div>

              <div className={`${LINE_GRID} border-t border-[#1D1D1F]/[0.10] pt-2 text-sm font-bold tabular-nums`}>
                <span />
                <span className="flex items-center justify-between gap-2">
                  <Button variant="ghost" size="sm" onClick={() => addLine(false)}><Plus size={14} /> Add line</Button>
                  <span className="text-xs font-semibold uppercase tracking-wide text-[#86868B]">Total</span>
                </span>
                <span className="px-3 text-right">{gaFormatINR(totalDebit)}</span>
                <span className="px-3 text-right">{gaFormatINR(totalCredit)}</span>
                <span />
              </div>
              {lacking > 0 && (
                <p className="mt-2 text-xs text-amber-700">
                  {lacking === 1 ? 'One line lacks' : `${lacking} lines lack`} a dimension its ledger asks for. It saves all the same; the reports by dimension leave it out.
                </p>
              )}
            </div>

            <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_14rem]">
              <Field label="Narration">
                <Textarea value={narration} data-ga-field="narration" data-ga-cell="narration" rows={2}
                  className={redRing(problems.narration)}
                  onChange={e => { setNarration(e.target.value); setProblems(p => ({ ...p, narration: '' })); }} />
                {problems.narration && cellProblem(problems.narration)}
              </Field>
              <Field label="Reference">
                <Input value={reference} placeholder="Cheque or UTR no." data-ga-field="reference" data-ga-cell="reference"
                  className={redRing(problems.reference)}
                  onChange={e => { setReference(e.target.value); setProblems(p => ({ ...p, reference: '' })); }} />
                {problems.reference && cellProblem(problems.reference)}
              </Field>
            </div>

            {notice && <p className="mt-3 rounded-xl bg-[#E1EFFF]/70 px-3 py-2 text-sm font-medium text-[#0064D2]">{notice}</p>}
            <KeyBar bindings={keys} sticky={false} />
            <p className="mt-1 text-[11px] text-[#86868B]">
              Enter moves to the next field, Shift+Enter back. Enter on the last field of an unbalanced voucher adds the line that balances it.
              Ctrl+A or Ctrl/Cmd+Enter accepts.
            </p>
          </div>
          <div className="lg:border-l lg:border-[#1D1D1F]/[0.06] lg:pl-3"><ActionRail bindings={keys} title={gaTypeLabel(type)} sticky={false} /></div>
        </div>
      </Modal>
      {creatingFor != null && (
        <CreateLedgerModal bookId={book.id} name={creatingFor.name} onClose={stopCreating}
          onCreated={ledger => { const { key } = creatingFor; setCreatingFor(null); addLedger(ledger); pickLedger(key, ledger.id, ledger); }} />
      )}
      <ConfirmDialog open={asking} onClose={() => setAsking(false)} onConfirm={() => { close(); }} danger
        title="Close without saving?" message="What you typed in this voucher has not been saved, and will be lost." confirmLabel="Close and lose it" />
    </>
  );
}
