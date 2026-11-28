// EntryForm: the ONE form behind the six receivables and payables entries (design 2026-11-20 §8.2; master design §3, §6, §8):
// a sales invoice, a credit note or a debit note to a customer, a purchase bill, a debit note to a vendor, a receipt and a payment.
// SalesInvoiceForm, CreditNoteForm, DebitNoteForm, PurchaseBillForm, ReceiptForm and PaymentForm (master §6's paths) each draw it
// with their kind:
//
//   <EntryForm kind="sales_invoice" book={book} can={can} onDone={result => …} voucherId={draftId} preset={{ party_ledger_id }} />
//
// It opens in a modal (create and alter are modals: master §8). What it shows is Tally's (master §8 item 4): the type and the
// number, the date with its weekday (F2), the party with its balance, the particulars with amounts (a ledger's balance shown as it
// is picked) and the narration. GST, TCS and TDS appear only when they apply; so does the bill-wise part — a New Ref for an invoice
// or a bill, the invoice a note is against, and for a receipt or payment Agst Ref (oldest first, or the bills picked), Advance or
// On Account (lib arap.js GA_ARAP_SETTLEMENTS).
//
// The pickers offer the Compliance slice's masters (GET /general-accounting/hsn-codes and /tax-codes): the HSN/SAC field the book's
// codes with today's rate (leaving it fills a blank description), the GST rate field the GST codes, the TDS section the TDS codes
// (a receipt's section names its rule, which rides on the tax row). Typing anything else stays allowed; the rules decide the rate.
//
// It computes nothing itself that the books keep: as it is typed, the server builds the entry (POST /general-accounting/arap/preview)
// and the right column shows the lines as they will post, the taxes, the totals, and the server's warnings (never a block) and
// problems (what stops the save). Accept (Ctrl+A) saves the draft (POST /general-accounting/arap/entries, or PUT …/:id when editing
// one) and submits it (POST /general-accounting/vouchers/:id/submit): it posts, or waits for an Approver under the book's rules.
// Save draft (Ctrl+S) only saves. A save key made once per opened form rides on the create, so a retry never makes a second draft;
// a create whose answer was lost and is sent again gets the first draft back, and what is on screen is then written to it.
//
// Keys (shown on the bar and the rail, every one clickable): Enter walks the fields (Shift+Enter back; Enter on the last field of
// the last line adds a line), Ctrl+A accepts, Ctrl+S saves a draft, Esc steps out of a field, then asks before leaving unsaved
// work, Alt+D deletes (discards) a saved draft, F2 goes to the date, Ctrl+I shows more details, Ctrl+O opens the party, Alt+N adds a
// line, Alt+T shows the TDS part. onDone(result) is called with { voucher, posted } when it saved, and with null when it was left.
//
// Own invoicing (design 2026-11-21-ga-own-invoicing §8.2, §8.5–§8.9, §8.16; plan 2026-11-23 Task 19): a line is an ERP item
// (trade/ItemPicker: the party's products on a sale, materials on a purchase, Alt+A every item; its HSN, unit and UQC filled, the ledger
// left to the posting rule, which the preview names) or a ledger (LedgerPicker, Alt+C makes one on the spot), with a second row for its
// text, its packages and, on a ledger line, "an item the ERP doesn't have yet". A note offers the lines of the invoice or bill it is
// against. F4 on a sales invoice adds lines from the party's open orders (trade/FromOrders; preset.from_order_lines opens it with those
// lines ticked). The bill-to and ship-to (or the supplier's address) are the party's addresses (trade/AddressPicker), copied onto the
// document; the references and dispatch are in More details (trade/DetailsPanel), a new invoice's transport taken from the party's last
// one. After posting, what the submit warns is said.
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, Checkbox, ConfirmDialog, Field, Input, Select, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import LedgerPicker, { useBookLedgers } from '../LedgerPicker.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { storage } from '../../../lib/safeStorage.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaFormatINR, gaToPaiseTyped } from '../../../lib/general-accounting/money.js';
import { gaAmountText, gaNewSaveKey } from '../../../lib/general-accounting/voucher.js';
import {
  GA_ARAP_SETTLEMENTS, GA_ARAP_TAX_TYPES, gaArapEmptyItem, gaArapItemsForm, gaArapKindOf, gaArapLineValue, gaArapMoneyForm, gaArapStateFromForm,
  gaArapTdsRuleOf, gaArapTdsSections, gaArapWeekday,
} from '../../../lib/general-accounting/arap.js';
import ActionRail from '../shell/ActionRail.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import { ArapNotes, ArapSection, DayText, Money, useArapContext, useArapTaxLists } from './ArapParts.jsx';
import ItemPicker from '../trade/ItemPicker.jsx';
import AddressPicker, { AddressFields, gaAddressCopy } from '../trade/AddressPicker.jsx';
import DetailsPanel from '../trade/DetailsPanel.jsx';
import FromOrders from '../trade/FromOrders.jsx';

const LAST_DATE = 'ga_last_date';
const ITEM_KINDS = ['sales_invoice', 'credit_note', 'debit_note', 'purchase_bill', 'vendor_debit_note'];
let seed = 0;
const blankLine = purchase => ({
  key: ++seed, ledger_id: null, description: '', hsn_sac: '', qty: '', unit: '', rate: '', amount_text: '', tax_type: 'taxable', gst_rate: '',
  rate_confirmed: false, itc: purchase ? 'eligible' : undefined, dims: {},
  item: null, uqc: '', packages: '', erp_missing: false, order_line_id: null, against_line_id: null, mode: 'item',
});
const withKeys = (lines, purchase) => {
  const out = (lines ?? []).map(l => ({ ...blankLine(purchase), ...l, key: ++seed, mode: l.item || l.ledger_id == null ? 'item' : 'ledger' }));
  return out.length ? out : [blankLine(purchase)];
};
const SELLS = ['sales_invoice', 'credit_note', 'debit_note'];

function startState(kind, { date, preset }) {
  const purchase = kind === 'purchase_bill' || kind === 'vendor_debit_note';
  const base = { party_ledger_id: preset?.party_ledger_id ?? null, date, narration: '', reference: '' };
  if (!ITEM_KINDS.includes(kind)) {
    return {
      ...base, bank_ledger_id: preset?.bank_ledger_id ?? null, amount_text: preset?.amount_paise ? gaAmountText(preset.amount_paise) : '',
      settlement: { mode: preset?.mode ?? 'auto', picks: {} }, instrument: { kind: '', number: '', date: '' },
      tds_on: false, tds_text: '', tds_base_text: '', tds_section: '', tds_rule_key: '', advance_gst: { apply: false }, tds: { apply: false },
    };
  }
  return {
    ...base, bill_ref: '', bill_date: '', due_date: '', place_of_supply: '', supply_type: '', export_with_tax: false, reverse_charge: false,
    against_voucher_id: preset?.against_voucher_id ?? null, adjust_on_account: false, round_off: true, supplier_state: '',
    lines: [blankLine(purchase)], tcs: { apply: false }, tds: { apply: false },
    bill_to: null, ship_to: null, supplier_address: null, dispatch_from: null, details: {},
  };
}

// The sentence of the first problem at a field ("lines[2].gst_rate"), or none.
const problemAt = (problems, field) => problems?.find(p => p.field === field)?.message ?? null;
const redRing = bad => (bad ? 'ring-2 ring-red-300' : '');

export default function EntryForm({ kind, book, can, onDone, voucherId = null, preset = null }) {
  const meta = gaArapKindOf(kind);
  const items = ITEM_KINDS.includes(kind);
  const purchase = kind === 'purchase_bill' || kind === 'vendor_debit_note';
  const receipt = kind === 'receipt';
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const period = useGaPeriod();
  const { ledgers, add: addLedger } = useBookLedgers(book.id);

  // ── The state on screen ──────────────────────────────────────────────────────────────────
  const firstDate = (() => {
    const kept = storage.getItem(LAST_DATE);
    const day = /^\d{4}-\d{2}-\d{2}$/.test(kept ?? '') ? kept : period.date;
    return book.books_begin && day < book.books_begin ? book.books_begin : day;
  })();
  const [state, setState] = useState(() => startState(kind, { date: firstDate, preset }));
  const [loaded, setLoaded] = useState(voucherId == null);
  const [savedId, setSavedId] = useState(voucherId);
  const [number, setNumber] = useState(null);
  const [more, setMore] = useState(false);
  const [showTds, setShowTds] = useState(false);
  const [asking, setAsking] = useState(null);      // 'leave' | 'discard'
  const [saving, setSaving] = useState(false);
  const [doubleBooking, setDoubleBooking] = useState(null);   // { message, post }: the ERP integration books these too (an admin confirms)
  const [fromOrders, setFromOrders] = useState(null);   // { ticked: [line id] } while From orders is open
  // From orders (F4, or its link): a picker's list left open would stay drawn over the dialog, so the field is left first
  const openFromOrders = () => { document.activeElement?.blur?.(); setFromOrders({ ticked: [] }); };
  const [extraAddresses, setExtraAddresses] = useState([]);
  const saveKey = useRef(gaNewSaveKey());
  const bodyRef = useRef(null);
  const set = patch => setState(s => ({ ...s, ...(typeof patch === 'function' ? patch(s) : patch) }));
  const setLine = (key, patch) => setState(s => ({ ...s, lines: s.lines.map(l => (l.key === key ? { ...l, ...patch } : l)) }));

  // A draft reopened: its form as it was typed.
  useEffect(() => {
    if (voucherId == null) return undefined;
    let live = true;
    api.get(`/general-accounting/arap/entries/${voucherId}`).then(view => {
      if (!live) return;
      const form = view.form?.form;
      const next = form ? gaArapStateFromForm(kind, form, gaAmountText) : startState(kind, { date: view.voucher.voucher_date, preset });
      if (items) next.lines = withKeys(next.lines, purchase);
      if (!form) next.date = view.voucher.voucher_date;
      setState(next);
      setNumber(view.voucher.number);
      setLoaded(true);
      cleanAs.current = null;
    }).catch(e => { noAnswer(e); if (live) onDone(null); });
    return () => { live = false; };
  }, [voucherId]);   // eslint-disable-line react-hooks/exhaustive-deps

  // ── The facts, and the server's build of what is typed ───────────────────────────────────
  const { ctx } = useArapContext(book.id, { date: state.date, party: state.party_ledger_id, against: state.against_voucher_id });
  // The Compliance slice's masters, for the pickers: HSN/SAC codes, GST codes, TDS codes (each a datalist the field offers).
  const taxLists = useArapTaxLists(book.id);
  const listId = useId();
  const lists = { hsn: `${listId}hsn`, gst: `${listId}gst`, tdsRate: `${listId}tdsrate`, tdsSection: `${listId}tdssection` };
  const built = useMemo(() => (items ? gaArapItemsForm(state, gaToPaiseTyped) : gaArapMoneyForm(kind, state, gaToPaiseTyped)), [state, items, kind]);
  const bodyText = JSON.stringify(built.form);
  const [preview, setPreview] = useState(null);
  const askSeq = useRef(0);
  useEffect(() => {
    if (!loaded) return undefined;
    const seq = ++askSeq.current;
    const timer = setTimeout(() => {
      api.post('/general-accounting/arap/preview', { book_id: book.id, kind, form: built.form, voucher_id: voucherId })
        .then(answer => { if (seq === askSeq.current) setPreview(answer.preview); })
        .catch(() => { /* api.js said why; the last preview stays */ });
    }, 350);
    return () => clearTimeout(timer);
  }, [bodyText, loaded]);   // eslint-disable-line react-hooks/exhaustive-deps

  // Whether anything has been typed since the form opened or the server last took it.
  const cleanAs = useRef(null);
  if (cleanAs.current === null && loaded) cleanAs.current = bodyText;
  const dirty = loaded && bodyText !== cleanAs.current;
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;

  // ── The lists the pickers offer ──────────────────────────────────────────────────────────
  const sideParties = useMemo(() => new Map((ctx?.parties ?? []).filter(p => p.side === meta.side).map(p => [p.id, p])), [ctx, meta.side]);
  const partyLedgers = useMemo(() => (ledgers == null ? null : ledgers.filter(l => sideParties.has(l.id) || l.id === state.party_ledger_id)), [ledgers, sideParties, state.party_ledger_id]);
  const itemLedgers = useMemo(() => (ledgers == null ? null : ledgers.filter(l => !l.is_party && !l.is_bank_cash)), [ledgers]);
  const bankLedgers = useMemo(() => (ledgers == null ? null : ledgers.filter(l => l.is_bank_cash)), [ledgers]);
  const party = state.party_ledger_id == null ? null : sideParties.get(state.party_ledger_id) ?? null;
  const balanceOf = id => (ctx?.balances && Object.prototype.hasOwnProperty.call(ctx.balances, id) ? ctx.balances[id] : 0);
  // A receipt or payment opens on the first bank or cash ledger.
  // A default filled in is not something typed: the form is clean again after it.
  useEffect(() => {
    if (!items && state.bank_ledger_id == null && ctx?.bank_ledgers?.length) {
      set({ bank_ledger_id: ctx.bank_ledgers[0].id });
      if (!dirtyRef.current) cleanAs.current = null;
    }
  }, [ctx]);   // eslint-disable-line react-hooks/exhaustive-deps
  // The party's addresses as the document's (once a party, each time the party changes): the bill-to its billing address, the ship-to its
  // shipping one when that is another, a supplier's its billing one. A draft reopened keeps what it was saved with. A new invoice takes
  // its transport from the party's last one.
  const partyAddresses = useMemo(() => {
    const own = ctx?.party?.ledger_id === state.party_ledger_id ? (ctx?.party?.addresses ?? []) : [];
    return [...own, ...extraAddresses.filter(a => a.ledger_id === state.party_ledger_id && !own.some(o => o.id === a.id))];
  }, [ctx, extraAddresses, state.party_ledger_id]);
  const filledFor = useRef(voucherId == null ? null : 'loaded');
  useEffect(() => {
    if (!items || !loaded || state.party_ledger_id == null || ctx?.party?.ledger_id !== state.party_ledger_id) return;
    if (filledFor.current === 'loaded') { filledFor.current = state.party_ledger_id; return; }
    if (filledFor.current === state.party_ledger_id) return;
    filledFor.current = state.party_ledger_id;
    const list = ctx.party.addresses ?? [];
    const billing = list.find(a => a.default_billing) ?? list[0] ?? null;
    const shipping = list.find(a => a.default_shipping) ?? null;
    const patch = purchase
      ? { supplier_address: gaAddressCopy(billing) }
      : { bill_to: gaAddressCopy(billing), ship_to: shipping && shipping.id !== billing?.id ? gaAddressCopy(shipping) : null };
    const last = kind === 'sales_invoice' && voucherId == null ? ctx?.party?.last_dispatch ?? null : null;
    set(s => ({ ...patch, ...(last ? { details: { ...Object.fromEntries(Object.entries(last).filter(([, v]) => v != null)), ...s.details } } : {}) }));
    if (!dirtyRef.current) cleanAs.current = null;
  }, [ctx, loaded, state.party_ledger_id]);   // eslint-disable-line react-hooks/exhaustive-deps
  // A note follows the invoice (or bill) it is against (final review C1): once that is chosen, the note takes the invoice's bill-to (a
  // bill's supplier address), not the party's default — the GST the note carries is the invoice's either way (the build says so when the
  // address differs). A draft reopened keeps what it was saved with.
  const againstFilled = useRef(voucherId == null ? null : 'loaded');
  useEffect(() => {
    const id = state.against_voucher_id;
    if (!items || !loaded || id == null || ctx?.against?.id !== id) return;
    if (againstFilled.current === 'loaded') { againstFilled.current = id; return; }
    if (againstFilled.current === id) return;
    againstFilled.current = id;
    const from = purchase ? ctx.against.supplier_address : ctx.against.bill_to;
    if (!from) return;
    set(purchase ? { supplier_address: gaAddressCopy(ctx.against.supplier_address) } : { bill_to: gaAddressCopy(ctx.against.bill_to) });
    if (!dirtyRef.current) cleanAs.current = null;
  }, [ctx, loaded, state.against_voucher_id]);   // eslint-disable-line react-hooks/exhaustive-deps
  // A sales invoice opened with lines from orders (the Pending Orders report's Bill): From orders, those lines ticked.
  const presetShown = useRef(false);
  useEffect(() => {
    if (presetShown.current || kind !== 'sales_invoice' || !loaded || !preset?.from_order_lines?.length || state.party_ledger_id == null) return;
    presetShown.current = true;
    setFromOrders({ ticked: preset.from_order_lines });
  }, [loaded, state.party_ledger_id]);   // eslint-disable-line react-hooks/exhaustive-deps

  // TDS shows itself on the bill of a vendor whose ledger names a TDS rule.
  useEffect(() => {
    if (kind === 'purchase_bill' && party?.tds_rule_key && !showTds) setShowTds(true);
  }, [party?.id]);   // eslint-disable-line react-hooks/exhaustive-deps

  const problems = preview?.problems ?? [];
  const warnings = preview?.warnings ?? [];
  const sent = useMemo(() => {
    let n = -1;
    return items ? state.lines.map(l => (gaArapEmptyItem(l) ? null : ++n)) : [];
  }, [state.lines, items]);
  const lineProblem = (i, col) => (sent[i] == null ? null : problemAt(problems, `lines[${sent[i]}].${col}`));
  const itemOf = i => (sent[i] == null ? null : preview?.items?.[sent[i]] ?? null);

  // ── Focus and Enter ──────────────────────────────────────────────────────────────────────
  const fields = () => Array.from(bodyRef.current?.querySelectorAll('[data-af]') ?? []).filter(el => !el.disabled && el.offsetParent !== null);
  // The form opens with the keyboard in it, as Tally's entry does: on the party while none is chosen, else on the date. Once, as soon as
  // that field can take it (the party picker waits for the book's ledgers), so the Enter walk starts without a click.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    const at = bodyRef.current?.querySelector(state.party_ledger_id == null ? '[data-af="party"]' : '[data-af="date"]');
    const el = at && (at.matches('input, select, textarea, button') ? at : at.querySelector('input:not([type="hidden"]), button'));
    if (!el || el.disabled) return;
    opened.current = true;
    el.focus({ preventScroll: true });
  });
  const focusDate = () => bodyRef.current?.querySelector('[data-af="date"]')?.focus();
  const closeMenus = () => document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  const addLine = () => {
    const line = blankLine(purchase);
    setState(s => ({ ...s, lines: [...s.lines, line] }));
    setTimeout(() => bodyRef.current?.querySelector(`[data-line="${line.key}"] [data-af]`)?.focus(), 0);
  };
  const onKeyDown = e => {
    if (e.key !== 'Enter' || e.ctrlKey || e.metaKey || e.altKey) return;
    const el = e.target;
    if (!el?.hasAttribute?.('data-af') || el.tagName === 'TEXTAREA' || el.tagName === 'BUTTON') return;
    e.preventDefault();
    const list = fields();
    const at = list.indexOf(el);
    if (e.shiftKey) { list[Math.max(at - 1, 0)]?.focus(); return; }
    // Enter on the blank item of a new line leaves the grid for what comes after it; Enter on the last field of the last line adds a line,
    // as Tally walks on to the next one.
    const row = el.closest('[data-line]');
    if (items && row) {
      const lineKey = row.getAttribute('data-line');
      const line = state.lines.find(x => String(x.key) === lineKey);
      const own = list.filter(x => x.closest('[data-line]')?.getAttribute('data-line') === lineKey);
      if (line && state.lines.length > 1 && gaArapEmptyItem(line) && own[0] === el) {
        const after = list[list.indexOf(own[own.length - 1]) + 1];
        if (after) { closeMenus(); after.focus(); return; }
      }
    }
    if (items && row?.hasAttribute('data-last-line')) {
      const inRow = Array.from(row.querySelectorAll('[data-af]')).filter(x => !x.disabled && x.offsetParent !== null);
      if (inRow[inRow.length - 1] === el) { closeMenus(); addLine(); return; }
    }
    const next = list[at + 1];
    if (next) { closeMenus(); next.focus(); }
  };

  // ── Saving ───────────────────────────────────────────────────────────────────────────────
  const save = async ({ post, confirmDoubleBooking = false }) => {
    if (saving) return;
    if (built.bad.length) { toast.error("An amount on the form can't be read. Fix the field marked in red."); return; }
    setSaving(true);
    try {
      let voucher;
      if (savedId != null) {
        voucher = (await api.put(`/general-accounting/arap/entries/${savedId}`, { kind, form: built.form })).voucher;
      } else {
        const made = await api.post('/general-accounting/arap/entries', {
          book_id: book.id, kind, form: built.form, client_key: saveKey.current, ...(confirmDoubleBooking ? { confirm_double_booking: true } : {}),
        });
        voucher = made.voucher;
        setSavedId(voucher.id);
        // A create sent again (its first answer lost) gets the first draft back as it was: write what is on screen to it.
        if (voucher.existing) voucher = (await api.put(`/general-accounting/arap/entries/${voucher.id}`, { kind, form: built.form })).voucher;
      }
      cleanAs.current = bodyText;
      if (state.date) storage.setItem(LAST_DATE, state.date);
      if (!post) {
        toast.success('Saved as a draft');
        onDone({ voucher, posted: false });
        return;
      }
      const out = (await api.post(`/general-accounting/vouchers/${voucher.id}/submit`)).voucher;
      toast.success(out.status === 'posted' ? `Posted ${out.number}` : 'Sent for approval');
      for (const w of out.warnings ?? []) toast.info(w.message);
      onDone({ voucher: out, posted: out.status === 'posted' });
    } catch (e) {
      // The book's first own entry of a kind the ERP integration books too (final review I4): an admin may confirm and book it all the same;
      // anyone else is told why. api.js leaves this refusal to the form.
      if (e?.data?.code === 'GA_DOUBLE_BOOKING') {
        if (can('admin')) setDoubleBooking({ message: e.message, post });
        else toast.error(e.message);
      } else noAnswer(e);   // a refusal has been toasted by api.js; the form stays open with what was typed
    } finally {
      setSaving(false);
    }
  };
  const discard = async () => {
    try {
      await api.post(`/general-accounting/vouchers/${savedId}/discard`);
      toast.success('Draft discarded');
      onDone(null);
    } catch (e) { noAnswer(e); throw e; }
  };
  const leave = () => (dirty ? setAsking('leave') : onDone(null));
  const onEsc = () => {
    if (asking) { setAsking(null); return; }
    const el = document.activeElement;
    if (el && bodyRef.current?.contains(el) && el.hasAttribute?.('data-af')) { closeMenus(); el.blur(); return; }
    leave();
  };

  const mayEnter = can('enter');
  const keys = [
    { key: 'Ctrl+A', label: 'Accept', run: () => save({ post: true }), primary: true, disabled: !mayEnter || saving || problems.length > 0 || !preview },
    { key: 'Ctrl+S', label: 'Save draft', run: () => save({ post: false }), disabled: !mayEnter || saving || problems.length > 0 || !preview },
    { key: 'Esc', label: 'Quit', run: leave },
    savedId != null ? { key: 'Alt+D', label: 'Delete draft', run: () => setAsking('discard') } : null,
  ];
  const rail = [
    { key: 'F2', label: 'Date', run: focusDate },
    { key: 'Ctrl+I', label: more ? 'Fewer details' : 'More details', run: () => setMore(m => !m) },
    items ? { key: 'Alt+N', label: 'Add a line', run: addLine } : null,
    kind === 'sales_invoice' ? { key: 'F4', label: 'From orders', run: () => { if (state.party_ledger_id != null) openFromOrders(); else toast.info('Choose the customer first: From orders lists their open orders.'); } } : null,
    (kind === 'purchase_bill' || kind === 'payment' || receipt) ? { key: 'Alt+T', label: receipt ? 'TDS deducted' : 'TDS', run: () => (receipt ? set(s => ({ tds_on: !s.tds_on })) : setShowTds(v => !v)) } : null,
  ];
  useGaHotkeys([
    ...keys.filter(Boolean).filter(k => !k.disabled && k.key !== 'Esc').map(k => ({ key: k.key, label: k.label, run: k.run, inInputs: true })),
    ...rail.filter(Boolean).map(k => ({ key: k.key, label: k.label, run: k.run, inInputs: true })),
    { key: 'Esc', label: 'Quit', run: onEsc, inInputs: true },
  ], { scope: meta.label });

  // ── Pieces ───────────────────────────────────────────────────────────────────────────────
  const balanceLine = id => (id == null ? null : <span className="text-[11px] text-slate-400">Balance <Money paise={balanceOf(id)} drcr className="text-slate-500" /></span>);
  const states = ctx?.states ?? {};
  const stateOptions = Object.keys(states).sort().map(code => ({ value: code, label: `${code} · ${states[code]}` }));
  const totals = preview?.totals ?? {};
  const sideWord = meta.side === 'receivable' ? 'Customer' : 'Vendor';
  const showGst = items && (preview?.taxes ?? []).some(t => t.tax_kind === 'gst' && (t.cgst_paise || t.sgst_paise || t.igst_paise));
  const openBills = ctx?.party?.open_bills ?? [];
  const onAccount = ctx?.party?.on_account_paise ?? 0;
  const tdsRules = ctx?.rules?.tds ?? [];
  // A rule's TDS codes, for its name in the section picker ("Contractors (194C)").
  const codesOfRule = ruleKey => taxLists.tds.filter(c => c.rule_key === ruleKey).map(c => c.code);
  const ruleLabel = r => { const codes = codesOfRule(r.rule_key); return codes.length ? `${r.title} (${codes.join(', ')})` : r.title; };
  const tdsSections = gaArapTdsSections(taxLists.tds, tdsRules);
  const hsnOf = code => taxLists.hsn.find(h => h.code === String(code ?? '').replace(/[\s.]/g, '')) ?? null;
  const tdsRule = tdsRules.find(r => r.id === state.tds?.rule_id) ?? (party?.tds_rule_key ? tdsRules.find(r => r.rule_key === party.tds_rule_key) : null);
  const tdsVariants = tdsRule?.params?.variants ? Object.keys(tdsRule.params.variants) : [];
  const cert = (ctx?.certificates ?? []).find(c => c.ledger_id === party?.id && c.active && c.valid_from <= state.date && c.valid_to >= state.date);

  const header = (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
      <div>
        <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">{meta.label}</div>
        <div className="text-lg font-extrabold tracking-[-0.02em] text-[#1D1D1F]">No. {number ?? (savedId ? 'Draft' : 'New')}</div>
      </div>
      <div className="flex items-end gap-2">
        <Field label="Date (F2)" className="w-44">
          <Input type="date" data-af="date" value={state.date} onChange={e => set({ date: e.target.value })} className={redRing(problemAt(problems, 'date'))} />
        </Field>
        <div className="pb-2.5 text-sm font-semibold text-slate-500">{gaArapWeekday(state.date)}</div>
      </div>
    </div>
  );

  const partyBlock = (
    <div className="mb-4 grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
      <Field label={sideWord}>
        <LedgerPicker bookId={book.id} ledgers={partyLedgers} value={state.party_ledger_id} data-af="party"
          placeholder={`Choose the ${meta.side === 'receivable' ? 'customer' : 'vendor'}…`}
          onChange={id => set({ party_ledger_id: id, against_voucher_id: null, settlement: state.settlement ? { mode: state.settlement.mode, picks: {} } : undefined })} />
      </Field>
      {party && (
        <div className="self-end rounded-2xl bg-slate-50 px-3 py-2 text-xs text-slate-600">
          <div>Balance <Money paise={party.balance_paise} className="font-bold text-[#1D1D1F]" /> {party.balance_paise < 0 ? (meta.side === 'receivable' ? '(advance)' : '(advance paid)') : ''}</div>
          <div className="text-slate-400">
            {[party.gstin, party.state_code && states[party.state_code], party.credit_days ? `${party.credit_days} days' credit` : null,
              party.credit_limit_paise != null ? `limit ${gaFormatINR(party.credit_limit_paise)}` : null, party.msme?.is_msme ? `MSME${party.msme.category ? ` (${party.msme.category})` : ''}` : null]
              .filter(Boolean).join(' · ')}
          </div>
        </div>
      )}
    </div>
  );

  // An item picked: its name and codes kept, its HSN, unit and UQC filled; the ledger left to the posting rule.
  const pickItem = (key, item, fill) => setLine(key, item
    ? { item, ledger_id: null, erp_missing: false, hsn_sac: fill?.hsn_sac ?? '', unit: fill?.unit ?? '', uqc: fill?.uqc ?? '' }
    : { item: null });
  const switchMode = key => setState(s => ({ ...s, lines: s.lines.map(l => (l.key !== key ? l : l.mode === 'ledger'
    ? { ...l, mode: 'item', ledger_id: null, erp_missing: false } : { ...l, mode: 'ledger', item: null })) }));
  // A note's lines from the invoice or bill it is against: each a value line, or a quantity returned at the invoice's rate.
  const againstRows = (kind === 'credit_note' || kind === 'vendor_debit_note' || kind === 'debit_note') ? (ctx?.against?.rows ?? []) : [];
  const fromAgainst = (r, how) => {
    const line = {
      ...blankLine(purchase), mode: r.item_source ? 'item' : 'ledger', ledger_id: r.item_source ? null : r.ledger_id,
      item: r.item_source ? { source: r.item_source, id: r.item_id, code: r.item_code ?? null, name: r.item_name, party_code: r.party_item_code ?? null } : null,
      description: r.description ?? '', hsn_sac: r.hsn_sac ?? '', unit: r.unit ?? '', uqc: r.uqc ?? '', against_line_id: r.id,
      ...(how === 'qty' ? { rate: r.rate == null ? '' : String(r.rate) } : {}),
    };
    setState(s => ({ ...s, lines: [...s.lines.filter(l => !gaArapEmptyItem(l)), line] }));
  };
  const addFromOrders = added => {
    setFromOrders(null);
    setState(s => ({ ...s, lines: [...s.lines.filter(l => !gaArapEmptyItem(l)), ...added.map(a => ({ ...blankLine(purchase), ...a, mode: a.item ? 'item' : 'ledger' }))] }));
  };
  const itemRows = items && (
    <ArapSection title="Particulars" aside={kind === 'sales_invoice' && party ? <button type="button" className="text-xs font-semibold text-brand-600 hover:underline" onClick={openFromOrders}>From orders (F4)</button> : null}>
      {againstRows.length > 0 && (
        <div className="mb-2 rounded-2xl border border-slate-200/80 bg-slate-50/60 px-3 py-2 text-xs">
          <div className="mb-1 font-semibold text-slate-500">The lines of {purchase ? 'the bill' : 'the invoice'}</div>
          {againstRows.map(r => (
            <div key={r.id} className="flex items-center gap-2 py-0.5">
              <span className="min-w-0 flex-1 truncate">{r.item_name ?? r.description ?? 'A line'}{r.qty != null ? ` · ${r.qty} ${r.unit ?? ''} at ${r.rate}` : ''} · {gaFormatINR(r.taxable_paise)}</span>
              {r.qty != null && <button type="button" className="rounded-full bg-white px-2 py-0.5 font-semibold text-brand-600 shadow-sm" onClick={() => fromAgainst(r, 'qty')}>A quantity returned</button>}
              <button type="button" className="rounded-full bg-white px-2 py-0.5 font-semibold text-brand-600 shadow-sm" onClick={() => fromAgainst(r, 'value')}>A value</button>
            </div>
          ))}
        </div>
      )}
      <div className="overflow-x-auto rounded-2xl border border-slate-200/80">
        <table className="w-full min-w-[860px] text-sm">
          <thead>
            <tr className="bg-slate-50/80 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              <th className="px-2 py-1.5">Item or ledger</th>
              <th className="w-[4.5rem] px-2 py-1.5 text-right">Qty</th><th className="w-16 px-2 py-1.5">Unit</th><th className="w-20 px-2 py-1.5 text-right">Rate</th>
              <th className="w-28 px-2 py-1.5 text-right">Amount</th><th className="w-[5.5rem] px-2 py-1.5">HSN/SAC</th><th className="w-16 px-2 py-1.5">UQC</th>
              <th className="w-[9.5rem] px-2 py-1.5">GST</th>{purchase && <th className="w-28 px-2 py-1.5">Credit</th>}<th className="w-8" />
            </tr>
          </thead>
          <tbody>
            {state.lines.map((l, i) => {
              const value = l.qty && l.rate ? gaArapLineValue(l.qty, l.rate) : null;
              const item = itemOf(i);
              const last = i === state.lines.length - 1;
              const rateHint = item?.rule_key ? `${item.gst_rate}% rule` : 'rate %';
              const needsConfirm = Boolean(lineProblem(i, 'rate_confirmed')) || (l.gst_rate && !item?.rule_key && l.tax_type === 'taxable') || l.rate_confirmed;
              const onLedger = l.mode === 'ledger';
              return [
                <tr key={`${l.key}a`} data-line={l.key} className="border-t border-slate-100 align-top">
                  <td className="px-2 py-1.5">
                    {onLedger ? (
                      <LedgerPicker bookId={book.id} ledgers={itemLedgers} value={l.ledger_id} data-af="ledger" placeholder={purchase ? 'Purchase or expense…' : 'Sales ledger…'} canCreate={can('ledger')} onCreated={addLedger}
                        onChange={id => setLine(l.key, { ledger_id: id })} />
                    ) : (
                      <ItemPicker bookId={book.id} party={state.party_ledger_id} side={purchase ? 'purchase' : 'sales'} value={l.item} data-af="item"
                        onChange={(picked, fill) => pickItem(l.key, picked, fill)} />
                    )}
                    <div className="mt-0.5 flex items-center justify-between gap-2">
                      <button type="button" tabIndex={-1} className="text-[11px] font-semibold text-brand-600 hover:underline" onClick={() => switchMode(l.key)}>
                        {onLedger ? 'Use an item instead' : 'Use a ledger instead'}
                      </button>
                      {onLedger ? balanceLine(l.ledger_id) : item?.ledger_name ? <span className="truncate text-[11px] text-slate-400">posts to {item.ledger_name}</span> : null}
                    </div>
                    {(lineProblem(i, 'ledger_id') || lineProblem(i, 'item')) && <p className="text-[11px] text-red-600">{lineProblem(i, 'ledger_id') || lineProblem(i, 'item')}</p>}
                    {l.order_line_id != null && <p className="text-[11px] text-slate-400">From an order line</p>}
                  </td>
                  <td className="px-2 py-1.5"><Input data-af="qty" className={`text-right ${redRing(built.bad.includes(`lines[${i}].qty`))}`} value={l.qty} inputMode="decimal" onChange={e => setLine(l.key, { qty: e.target.value })} /></td>
                  <td className="px-2 py-1.5"><Input data-af="unit" value={l.unit} onChange={e => setLine(l.key, { unit: e.target.value })} /></td>
                  <td className="px-2 py-1.5"><Input data-af="rate" className={`text-right ${redRing(built.bad.includes(`lines[${i}].rate`))}`} value={l.rate} inputMode="decimal" onChange={e => setLine(l.key, { rate: e.target.value })} /></td>
                  <td className="px-2 py-1.5">
                    {value != null
                      ? <div className="h-10 pt-2.5 text-right font-semibold tabular-nums">{gaFormatINR(value)}</div>
                      : <Input data-af="amount" className={`text-right ${redRing(built.bad.includes(`lines[${i}].amount_paise`) || lineProblem(i, 'amount_paise'))}`} value={l.amount_text} inputMode="decimal"
                          onChange={e => setLine(l.key, { amount_text: e.target.value })} placeholder="0.00" />}
                  </td>
                  <td className="px-2 py-1.5">
                    <Input data-af="hsn" list={lists.hsn} value={l.hsn_sac} inputMode="numeric" onChange={e => setLine(l.key, { hsn_sac: e.target.value })} placeholder="4819"
                      title={hsnOf(l.hsn_sac) ? `${hsnOf(l.hsn_sac).description}${hsnOf(l.hsn_sac).rate_today != null ? ` · ${hsnOf(l.hsn_sac).rate_today}% today` : ''}` : 'HSN/SAC: pick from the book\'s codes or type it'}
                      onBlur={() => { const h = hsnOf(l.hsn_sac); if (h && !String(l.description ?? '').trim() && !l.item) setLine(l.key, { description: h.description }); }} />
                  </td>
                  <td className="px-2 py-1.5"><Input data-af="uqc" value={l.uqc} onChange={e => setLine(l.key, { uqc: e.target.value.toUpperCase() })} placeholder="NOS" /></td>
                  <td className="px-2 py-1.5">
                    <div className="flex gap-1">
                      <select data-af="taxtype" value={l.tax_type} onChange={e => setLine(l.key, { tax_type: e.target.value })}
                        className="h-10 w-[5.5rem] rounded-xl border border-[#1D1D1F]/[0.10] bg-white/75 px-1.5 text-xs">
                        {Object.entries(GA_ARAP_TAX_TYPES).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                      </select>
                      {l.tax_type === 'taxable' && (
                        <Input data-af="gst" list={lists.gst} className={`w-16 text-right ${redRing(lineProblem(i, 'gst_rate'))}`} value={l.gst_rate} inputMode="decimal" placeholder={rateHint}
                          onChange={e => setLine(l.key, { gst_rate: e.target.value, rate_confirmed: false })} title={item?.rule_key ? `${item.rule_key} v${item.rule_version}` : 'No active rule: type the rate and confirm it'} />
                      )}
                    </div>
                    {l.tax_type === 'taxable' && needsConfirm && (
                      <label className="mt-1 flex items-center gap-1 text-[11px] text-amber-700">
                        <input type="checkbox" data-af="confirm" checked={l.rate_confirmed} onChange={e => setLine(l.key, { rate_confirmed: e.target.checked })} /> Confirm {l.gst_rate || '…'}%
                      </label>
                    )}
                    {(lineProblem(i, 'gst_rate') || lineProblem(i, 'rate_confirmed')) && <p className="text-[11px] text-red-600">{lineProblem(i, 'gst_rate') || lineProblem(i, 'rate_confirmed')}</p>}
                  </td>
                  {purchase && (
                    <td className="px-2 py-1.5">
                      {l.tax_type === 'taxable' && (
                        <select data-af="itc" value={l.itc ?? 'eligible'} onChange={e => setLine(l.key, { itc: e.target.value })}
                          className="h-10 w-full rounded-xl border border-[#1D1D1F]/[0.10] bg-white/75 px-1.5 text-xs">
                          <option value="eligible">Eligible</option><option value="ineligible">Ineligible</option><option value="blocked">Blocked</option>
                        </select>
                      )}
                    </td>
                  )}
                  <td className="px-1 py-1.5">
                    <button type="button" tabIndex={-1} aria-label="Remove the line" className="mt-2 rounded p-1 text-slate-300 hover:bg-red-50 hover:text-red-600"
                      onClick={() => setState(s => ({ ...s, lines: s.lines.length > 1 ? s.lines.filter(x => x.key !== l.key) : [blankLine(purchase)] }))}>
                      <Trash2 size={14} />
                    </button>
                  </td>
                </tr>,
                <tr key={`${l.key}b`} data-line={l.key} {...(last ? { 'data-last-line': '' } : {})} className="align-top">
                  <td className="px-2 pb-2" colSpan={4}>
                    <Input data-af="description" value={l.description} onChange={e => setLine(l.key, { description: e.target.value })} placeholder="Line text (a batch, a size…)" />
                  </td>
                  <td className="px-2 pb-2" colSpan={2}>
                    <Input data-af="packages" value={l.packages} onChange={e => setLine(l.key, { packages: e.target.value })} placeholder="Packages (20 boxes)" />
                  </td>
                  <td className="px-2 pb-2" colSpan={purchase ? 4 : 3}>
                    {onLedger && (
                      <label className="flex items-center gap-1.5 pt-2 text-[11px] text-slate-600">
                        <input type="checkbox" data-af="erpmissing" checked={Boolean(l.erp_missing)} onChange={e => setLine(l.key, { erp_missing: e.target.checked })} />
                        an item the ERP doesn&apos;t have yet
                      </label>
                    )}
                  </td>
                </tr>,
              ];
            })}
          </tbody>
        </table>
      </div>
      <Button size="sm" variant="ghost" className="mt-1.5" onClick={addLine}><Plus size={13} /> Add a line <span className="text-slate-400">Alt+N</span></Button>
      {problemAt(problems, 'lines') && <p className="mt-1 text-xs text-red-600">{problemAt(problems, 'lines')}</p>}
    </ArapSection>
  );

  // The addresses: the bill-to and ship-to of a sale, the supplier's of a purchase — the party's, copied onto this document.
  const addressBlock = items && party && (
    <ArapSection title="Addresses">
      <div className={`grid gap-3 ${purchase ? '' : 'lg:grid-cols-2'}`}>
        {purchase ? (
          <AddressPicker bookId={book.id} ledgerId={state.party_ledger_id} addresses={ctx?.party?.addresses ? partyAddresses : []} value={state.supplier_address} states={states}
            label="Supplier's address" onChange={a => set({ supplier_address: a })} onAdded={a => setExtraAddresses(x => [...x, a])} />
        ) : (
          <>
            <AddressPicker bookId={book.id} ledgerId={state.party_ledger_id} addresses={ctx?.party?.addresses ? partyAddresses : []} value={state.bill_to} states={states}
              label="Bill to" onChange={a => set({ bill_to: a })} onAdded={a => setExtraAddresses(x => [...x, a])} />
            <div>
              <AddressPicker bookId={book.id} ledgerId={state.party_ledger_id} addresses={ctx?.party?.addresses ? partyAddresses : []} value={state.ship_to} states={states}
                label="Ship to" onChange={a => set({ ship_to: a })} onAdded={a => setExtraAddresses(x => [...x, a])} />
              {!state.ship_to && <p className="mt-1 text-[11px] text-slate-400">Blank: shipped to the bill-to.</p>}
            </div>
          </>
        )}
      </div>
    </ArapSection>
  );

  // The bill-wise part of an invoice, a bill or a note: only what applies.
  const raisedBills = ctx?.party?.raised ?? [];
  const noteAgainst = (kind === 'credit_note' || kind === 'vendor_debit_note' || kind === 'debit_note') && (
    <Field label={kind === 'debit_note' ? 'Against invoice (optional)' : `Against ${purchase ? 'bill' : 'invoice'}`} className="sm:w-80">
      <Select value={state.against_voucher_id ?? ''} data-af="against" onChange={e => set({ against_voucher_id: e.target.value ? Number(e.target.value) : null })}
        options={[{ value: '', label: '—' }, ...raisedBills.map(v => ({ value: v.id, label: `${v.number} · ${v.voucher_date} · ${gaFormatINR(v.total_paise)}` }))]}
        placeholder={party ? 'Choose the entry…' : 'Choose the party first'} />
    </Field>
  );
  const billWise = items && party && (
    <ArapSection title="Bill-wise">
      <div className="flex flex-wrap items-end gap-3">
        {(kind === 'sales_invoice' || kind === 'debit_note') && (
          <Field label="New Ref (left blank: the number it posts with)" className="sm:w-64"><Input data-af="billref" value={state.bill_ref} onChange={e => set({ bill_ref: e.target.value })} /></Field>
        )}
        {kind === 'purchase_bill' && (
          <>
            <Field label="Vendor's bill no." className="sm:w-52"><Input data-af="billref" value={state.bill_ref} onChange={e => set({ bill_ref: e.target.value })} className={redRing(problemAt(problems, 'bill_ref'))} /></Field>
            <Field label="Bill date" className="sm:w-44"><Input type="date" data-af="billdate" value={state.bill_date} onChange={e => set({ bill_date: e.target.value })} /></Field>
          </>
        )}
        {noteAgainst}
        {totals.due_date && <div className="pb-2.5 text-xs text-slate-500">Due <DayText day={state.due_date || totals.due_date} weekday /></div>}
      </div>
      {meta.raises && onAccount > 0 && (
        <div className="mt-2"><Checkbox label={`Adjust ${gaFormatINR(onAccount)} on account (advances, the oldest first)`} checked={state.adjust_on_account}
          onChange={e => set({ adjust_on_account: e.target.checked })} /></div>
      )}
    </ArapSection>
  );

  // TCS: only when a TCS rule is in force.
  const tcsRules = ctx?.rules?.tcs ?? [];
  const tcsBlock = kind === 'sales_invoice' && tcsRules.length > 0 && (
    <ArapSection title="TCS (confirm with your CA)">
      <div className="flex flex-wrap items-end gap-3">
        <Checkbox label="Collect TCS on this sale" checked={Boolean(state.tcs?.apply)} onChange={e => set(s => ({ tcs: { ...s.tcs, apply: e.target.checked, rule_id: s.tcs?.rule_id ?? tcsRules[0].id } }))} />
        {state.tcs?.apply && (
          <Field label="Rule" className="sm:w-72">
            <Select value={state.tcs.rule_id ?? ''} onChange={e => set(s => ({ tcs: { ...s.tcs, rule_id: Number(e.target.value) } }))}
              options={tcsRules.map(r => ({ value: r.id, label: r.title }))} />
          </Field>
        )}
      </div>
    </ArapSection>
  );

  // TDS on a purchase bill or a payment: shown for a vendor whose ledger names a rule, or by Alt+T.
  const tdsBlock = (kind === 'purchase_bill' || kind === 'payment') && (showTds || state.tds?.apply) && (
    <ArapSection title="TDS">
      <div className="flex flex-wrap items-end gap-3">
        <Checkbox label="Deduct TDS" checked={Boolean(state.tds?.apply)} onChange={e => set(s => ({ tds: { ...s.tds, apply: e.target.checked } }))} />
        {state.tds?.apply && tdsRules.length > 0 && (
          <Field label="Section (active rule)" className="sm:w-80">
            <Select value={state.tds.rule_id ?? tdsRule?.id ?? ''} onChange={e => set(s => ({ tds: { ...s.tds, rule_id: e.target.value ? Number(e.target.value) : null, variant: null } }))}
              options={[{ value: '', label: party?.tds_rule_key ? `As the ledger says (${party.tds_rule_key})` : '—' }, ...tdsRules.map(r => ({ value: r.id, label: ruleLabel(r) }))]} />
          </Field>
        )}
        {state.tds?.apply && tdsVariants.length > 0 && (
          <Field label="Kind" className="sm:w-48">
            <Select value={state.tds.variant ?? ''} onChange={e => set(s => ({ tds: { ...s.tds, variant: e.target.value || null } }))}
              options={[{ value: '', label: 'Standard' }, ...tdsVariants.map(v => ({ value: v, label: v.replace(/_/g, ' ') }))]} />
          </Field>
        )}
        {state.tds?.apply && tdsRules.length === 0 && (
          <>
            <Field label="No active TDS rule — rate %" className="w-44"><Input list={lists.tdsRate} value={state.tds.rate ?? ''} inputMode="decimal" onChange={e => set(s => ({ tds: { ...s.tds, rate: e.target.value, rate_confirmed: false } }))} /></Field>
            <Checkbox label="Confirm the rate" checked={Boolean(state.tds.rate_confirmed)} onChange={e => set(s => ({ tds: { ...s.tds, rate_confirmed: e.target.checked } }))} />
          </>
        )}
        {state.tds?.apply && (
          <Field label="On (blank: the taxable value)" className="w-44"><Input value={state.tds.base_text ?? ''} inputMode="decimal" onChange={e => set(s => ({ tds: { ...s.tds, base_text: e.target.value } }))} /></Field>
        )}
        {state.tds?.apply && cert && <Checkbox label={`Use certificate ${cert.certificate_no} (${cert.rate}%)`} checked={state.tds.use_certificate !== false} onChange={e => set(s => ({ tds: { ...s.tds, use_certificate: e.target.checked } }))} />}
      </div>
      {problemAt(problems, 'tds.rule_id') && <p className="mt-1 text-xs text-red-600">{problemAt(problems, 'tds.rule_id')}</p>}
    </ArapSection>
  );

  // A receipt's or payment's money and its settlement.
  const settle = state.settlement ?? { mode: 'auto', picks: {} };
  const typed = text => { try { return text ? gaToPaiseTyped(text) : 0; } catch { return 0; } };
  const pickTotal = Object.values(settle.picks ?? {}).reduce((s, t) => s + typed(t), 0);
  // A pick box opened empty offers what is left of the money, up to what the bill owes.
  const prefillPick = bill => {
    const money = typed(state.amount_text) + (receipt && state.tds_on ? typed(state.tds_text) : 0);
    const left = Math.max(money - pickTotal, 0);
    if (left > 0) set({ settlement: { ...settle, picks: { ...(settle.picks ?? {}), [bill.id]: gaAmountText(Math.min(left, bill.outstanding_paise)) } } });
  };
  const moneyBlock = !items && (
    <>
      <div className="mb-4 grid gap-3 sm:grid-cols-2">
        <Field label={receipt ? 'Received into' : 'Paid from'}>
          <LedgerPicker bookId={book.id} ledgers={bankLedgers} value={state.bank_ledger_id} data-af="bank" onChange={id => set({ bank_ledger_id: id })} placeholder="Bank or cash…" />
          <div className="mt-0.5">{balanceLine(state.bank_ledger_id)}</div>
        </Field>
        <Field label={receipt ? 'Amount received' : 'Amount (to the party)'}>
          <Input data-af="amount" className={`text-right text-base font-bold ${redRing(built.bad.includes('amount_paise') || problemAt(problems, 'amount_paise'))}`} value={state.amount_text} inputMode="decimal"
            onChange={e => set({ amount_text: e.target.value })} placeholder="0.00" />
        </Field>
      </div>
      {receipt && state.tds_on && (
        <ArapSection title="TDS the customer deducted">
          <div className="flex flex-wrap gap-3">
            <Field label="TDS amount" className="w-40"><Input data-af="tds" className="text-right" value={state.tds_text} inputMode="decimal" onChange={e => set({ tds_text: e.target.value })} /></Field>
            <Field label="On (optional)" className="w-40"><Input className="text-right" value={state.tds_base_text} inputMode="decimal" onChange={e => set({ tds_base_text: e.target.value })} /></Field>
            <Field label="Section (optional)" className="w-56">
              <Input list={lists.tdsSection} value={state.tds_section}
                onChange={e => set({ tds_section: e.target.value, tds_rule_key: gaArapTdsRuleOf(tdsSections, e.target.value) ?? '' })} />
            </Field>
          </div>
          {state.tds_rule_key && <p className="mt-1 text-[11px] text-slate-400">Rule {state.tds_rule_key}</p>}
        </ArapSection>
      )}
      {party && (
        <ArapSection title="Bill-wise" aside={openBills.length ? <span className="text-[11px] text-slate-400">{openBills.length} open · <Money paise={ctx?.party?.open_paise ?? 0} /></span> : null}>
          <div className="mb-2 flex flex-wrap gap-1.5">
            {Object.entries(GA_ARAP_SETTLEMENTS).filter(([mode]) => openBills.length || (mode !== 'auto' && mode !== 'pick')).map(([mode, label]) => (
              <button key={mode} type="button" data-af={`settle-${mode}`} onClick={() => set({ settlement: { mode, picks: settle.picks ?? {} } })}
                className={`rounded-full px-3 py-1 text-xs font-semibold ${settle.mode === mode ? 'bg-[#0A84FF] text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>{label}</button>
            ))}
          </div>
          {!openBills.length && <p className="text-xs text-slate-500">{party.name} has no open bills: the money stays on account{settle.mode === 'advance' ? ', marked as an advance' : ''}.</p>}
          {settle.mode === 'pick' && openBills.length > 0 && (
            <div className="rounded-2xl border border-slate-200/80">
              {openBills.map(b => (
                <div key={b.id} className="flex items-center gap-3 border-b border-slate-100 px-3 py-1.5 text-sm last:border-0">
                  <span className="w-40 truncate font-semibold">{b.bill_ref}</span>
                  <span className="w-28 text-xs text-slate-500"><DayText day={b.due_date} /></span>
                  <span className="flex-1 text-right text-xs text-slate-500">owes <Money paise={b.outstanding_paise} /></span>
                  <Input data-af="pick" className="w-36 text-right" inputMode="decimal" value={settle.picks?.[b.id] ?? ''} placeholder="0.00"
                    onChange={e => set({ settlement: { ...settle, picks: { ...(settle.picks ?? {}), [b.id]: e.target.value } } })}
                    onFocus={e => { if (!e.target.value) prefillPick(b); }} />
                </div>
              ))}
              <div className="flex justify-end px-3 py-1.5 text-xs text-slate-500">Picked <Money paise={pickTotal} className="ml-1 font-semibold" /></div>
            </div>
          )}
          {receipt && settle.mode === 'advance' && (
            <div className="mt-2">
              <Checkbox label="GST on this advance (services — confirm with your CA)" checked={Boolean(state.advance_gst?.apply)} onChange={e => set(s => ({ advance_gst: { ...s.advance_gst, apply: e.target.checked } }))} />
              {state.advance_gst?.apply && (
                <div className="mt-2 flex flex-wrap gap-3">
                  <Field label="SAC" className="w-32"><Input list={lists.hsn} value={state.advance_gst.hsn_sac ?? ''} onChange={e => set(s => ({ advance_gst: { ...s.advance_gst, hsn_sac: e.target.value } }))} /></Field>
                  <Field label="Rate %" className="w-24"><Input value={state.advance_gst.gst_rate ?? ''} onChange={e => set(s => ({ advance_gst: { ...s.advance_gst, gst_rate: e.target.value, rate_confirmed: false } }))} /></Field>
                  <Checkbox label="Confirm the rate" checked={Boolean(state.advance_gst.rate_confirmed)} onChange={e => set(s => ({ advance_gst: { ...s.advance_gst, rate_confirmed: e.target.checked } }))} />
                  <Field label="Held in" className="sm:w-72">
                    <LedgerPicker bookId={book.id} ledgers={itemLedgers} value={state.advance_gst.adjust_ledger_id ?? null} onChange={id => set(s => ({ advance_gst: { ...s.advance_gst, adjust_ledger_id: id } }))} placeholder="GST on advances ledger…" />
                  </Field>
                </div>
              )}
            </div>
          )}
        </ArapSection>
      )}
    </>
  );

  const moreBlock = more && (
    <ArapSection title="More details">
      <div className="grid gap-3 sm:grid-cols-3">
        {/* A purchase bill's reference IS the vendor's bill number (the GST returns read it): no second field for it. A debit note to
            a vendor's is the vendor's credit note number, what GSTR-2B shows for the return. */}
        {kind !== 'purchase_bill' && (
          <Field label={kind === 'vendor_debit_note' ? "Vendor's credit note no." : items ? "Buyer's order / reference" : 'Reference (blank: the cheque or UTR)'}>
            <Input value={state.reference} onChange={e => set({ reference: e.target.value })} />
          </Field>
        )}
        {items && (meta.raises) && <Field label="Due date (blank: by the credit days)"><Input type="date" value={state.due_date} onChange={e => set({ due_date: e.target.value })} /></Field>}
        {items && (
          <Field label="Place of supply">
            <Select value={state.place_of_supply} onChange={e => set({ place_of_supply: e.target.value })} options={[{ value: '', label: 'As the party is' }, ...stateOptions]} />
          </Field>
        )}
        {items && !purchase && (
          <Field label="Supply">
            <Select value={state.supply_type} onChange={e => set({ supply_type: e.target.value })}
              options={[{ value: '', label: 'B2B if a GSTIN, else B2C' }, { value: 'b2b', label: 'B2B' }, { value: 'b2c', label: 'B2C' }, { value: 'export', label: 'Export' }, { value: 'sez', label: 'SEZ' }]} />
          </Field>
        )}
        {items && purchase && (
          <Field label="Supplier's state">
            <Select value={state.supplier_state} onChange={e => set({ supplier_state: e.target.value })} options={[{ value: '', label: 'As the vendor is' }, ...stateOptions]} />
          </Field>
        )}
        {items && <div className="flex items-end pb-2"><Checkbox label="Reverse charge" checked={state.reverse_charge} onChange={e => set({ reverse_charge: e.target.checked })} /></div>}
        {items && (state.supply_type === 'export' || state.supply_type === 'sez') && <div className="flex items-end pb-2"><Checkbox label="IGST paid (not under LUT)" checked={state.export_with_tax} onChange={e => set({ export_with_tax: e.target.checked })} /></div>}
        {items && <div className="flex items-end pb-2"><Checkbox label="Round off to the rupee" checked={state.round_off !== false} onChange={e => set({ round_off: e.target.checked })} /></div>}
        {items && (
          <div className="sm:col-span-3">
            <DetailsPanel value={state.details} onChange={patch => set(st => ({ details: { ...(st.details ?? {}), ...patch } }))}
              ordersLinked={state.lines.some(l => l.order_line_id != null)} />
            {SELLS.includes(kind) && (
              <div className="mt-3 rounded-2xl border border-slate-200/80 px-3 py-2">
                <div className="flex items-center justify-between text-xs font-semibold text-slate-500">
                  <span>Dispatch from {state.dispatch_from ? '' : "· the book's own address"}</span>
                  <button type="button" className="text-[11px] font-semibold text-brand-600 hover:underline"
                    onClick={() => set({ dispatch_from: state.dispatch_from ? null : gaAddressCopy({}) })}>
                    {state.dispatch_from ? "Back to the book's own address" : 'From another place'}
                  </button>
                </div>
                {state.dispatch_from && <AddressFields value={state.dispatch_from} states={states} gstin={false} onChange={a => set({ dispatch_from: a })} />}
              </div>
            )}
          </div>
        )}
        {!items && (
          <>
            <Field label="Mode">
              <Select value={state.instrument?.kind ?? ''} onChange={e => set(s => ({ instrument: { ...s.instrument, kind: e.target.value } }))}
                options={[{ value: '', label: '—' }, ...['cheque', 'neft', 'rtgs', 'imps', 'upi', 'cash', 'card', 'other'].map(k => ({ value: k, label: k.toUpperCase() }))]} />
            </Field>
            <Field label="Cheque / UTR no."><Input value={state.instrument?.number ?? ''} onChange={e => set(s => ({ instrument: { ...s.instrument, number: e.target.value } }))} /></Field>
            <Field label="Instrument date"><Input type="date" value={state.instrument?.date ?? ''} onChange={e => set(s => ({ instrument: { ...s.instrument, date: e.target.value } }))} /></Field>
          </>
        )}
      </div>
    </ArapSection>
  );

  // The right column: the entry as it will post.
  const previewCol = (
    <div className="space-y-3">
      <div className="rounded-2xl border border-slate-200/80 bg-white/70">
        <div className="border-b border-slate-100 px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">As it will post</div>
        {preview?.lines?.length ? (
          <table className="w-full table-fixed text-[11.5px]">
            <colgroup><col /><col className="w-[30%]" /><col className="w-[30%]" /></colgroup>
            <thead><tr className="text-[10px] uppercase tracking-wide text-slate-400"><th className="px-3 py-1 text-left font-semibold">Ledger</th>
              <th className="px-1 py-1 text-right font-semibold">Dr</th><th className="px-3 py-1 text-right font-semibold">Cr</th></tr></thead>
            <tbody>
              {preview.lines.map(l => (
                <tr key={l.line_no} className="border-t border-slate-50 align-top">
                  <td className="px-3 py-1.5"><div className="truncate font-medium text-[#1D1D1F]" title={l.ledger_name}>{l.ledger_name}</div>
                    {l.bill_ref && <div className="truncate text-[10.5px] text-slate-400">Bill {l.bill_ref}</div>}</td>
                  <td className="px-1 py-1.5 text-right tabular-nums">{l.debit_paise ? gaFormatINR(l.debit_paise) : ''}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{l.credit_paise ? gaFormatINR(l.credit_paise) : ''}</td>
                </tr>
              ))}
              <tr className="border-t border-slate-100 bg-slate-50/70 font-bold"><td className="px-3 py-1.5">Total</td>
                <td className="px-1 py-1.5 text-right tabular-nums">{gaFormatINR(preview.debit_paise)}</td>
                <td className="px-3 py-1.5 text-right tabular-nums">{gaFormatINR(preview.credit_paise)}</td></tr>
            </tbody>
          </table>
        ) : <p className="px-3 py-4 text-xs text-slate-400">{preview ? 'Nothing to post yet.' : 'Working it out…'}</p>}
      </div>
      {items && (
        <div className="rounded-2xl border border-slate-200/80 bg-white/70 px-3 py-2 text-xs">
          <Row label="Taxable value" paise={totals.taxable_paise} />
          {showGst && totals.intra && <><Row label="CGST" paise={totals.cgst_paise} /><Row label="SGST" paise={totals.sgst_paise} /></>}
          {showGst && !totals.intra && <Row label="IGST" paise={totals.igst_paise} />}
          {totals.rcm_paise > 0 && <Row label="GST on reverse charge" paise={totals.rcm_paise} />}
          {totals.tcs_paise > 0 && <Row label="TCS" paise={totals.tcs_paise} />}
          {totals.round_off_paise ? <Row label="Round off" paise={totals.round_off_paise} /> : null}
          <Row label={purchase ? 'Bill total' : 'Invoice total'} paise={totals.invoice_total_paise} strong />
          {totals.tds_paise > 0 && <><Row label="TDS" paise={-totals.tds_paise} /><Row label={`To the ${meta.side === 'receivable' ? 'customer' : 'vendor'}`} paise={totals.party_paise} strong /></>}
          {totals.place_of_supply && <div className="mt-1 text-[10.5px] text-slate-400">Place of supply {totals.place_of_supply} · {totals.intra ? 'intra-state' : 'inter-state'} · {String(totals.supply ?? '').toUpperCase()}</div>}
        </div>
      )}
      {!items && preview && (
        <div className="rounded-2xl border border-slate-200/80 bg-white/70 px-3 py-2 text-xs">
          <Row label={receipt ? 'Into the bank' : 'Out of the bank'} paise={totals.bank_paise} />
          {totals.tds_paise > 0 && <Row label="TDS" paise={totals.tds_paise} />}
          <Row label={receipt ? 'Credited to the customer' : 'Debited to the vendor'} paise={totals.party_paise} strong />
        </div>
      )}
      <ArapNotes warnings={warnings} problems={problems} />
      <ActionRail bindings={rail.filter(Boolean)} title="Keys" sticky={false} />
    </div>
  );

  return (
    <>
      <Modal open size="xl" title={`${meta.label} — ${book.name}`} onClose={leave}
        footer={<div className="flex w-full flex-wrap items-center justify-between gap-2"><KeyBar bindings={keys.filter(Boolean)} sticky={false} />
          {!mayEnter && <span className="text-xs text-slate-500">This login reads the books; it can't save entries.</span>}</div>}>
        {!loaded ? <div className="py-16 text-center text-sm text-slate-400">Loading the draft…</div> : (
          <div ref={bodyRef} onKeyDown={onKeyDown} className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
            <div>
              {header}
              {partyBlock}
              {moneyBlock}
              {addressBlock}
              {itemRows}
              {billWise}
              {tcsBlock}
              {tdsBlock}
              {moreBlock}
              <Field label="Narration"><Textarea data-af="narration" value={state.narration} onChange={e => set({ narration: e.target.value })} /></Field>
              <datalist id={lists.hsn}>
                {taxLists.hsn.map(h => <option key={h.code} value={h.code}>{`${h.description}${h.rate_today != null ? ` · ${h.rate_today}%` : ''}`}</option>)}
              </datalist>
              <datalist id={lists.gst}>
                {taxLists.gst.map(g => <option key={g.code} value={String(g.rate)}>{`${g.code}${g.label ? ` — ${g.label}` : ''}`}</option>)}
              </datalist>
              <datalist id={lists.tdsRate}>
                {taxLists.tds.filter(c => c.rate != null).map(c => <option key={c.code} value={String(c.rate)}>{`${c.code}${c.label ? ` — ${c.label}` : ''}`}</option>)}
              </datalist>
              <datalist id={lists.tdsSection}>
                {tdsSections.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
              </datalist>
            </div>
            {previewCol}
          </div>
        )}
      </Modal>
      {fromOrders && state.party_ledger_id != null && (
        <FromOrders book={book} party={state.party_ledger_id} ticked={fromOrders.ticked} onAdd={addFromOrders} onClose={() => setFromOrders(null)} />
      )}
      <ConfirmDialog open={asking === 'leave'} onClose={() => setAsking(null)} onConfirm={() => onDone(null)} danger
        title="Leave without saving?" confirmLabel="Leave" message="What you typed on this form is not saved. Save it as a draft (Ctrl+S) to keep it." />
      <ConfirmDialog open={asking === 'discard'} onClose={() => setAsking(null)} onConfirm={discard} danger
        title="Delete this draft?" confirmLabel="Delete draft" message="The draft is kept in the trail but never gets a number, and cannot be brought back." />
      <ConfirmDialog open={doubleBooking != null} onClose={() => setDoubleBooking(null)} danger title="Booked twice?"
        message={doubleBooking?.message} confirmLabel="Book it anyway (admin)"
        onConfirm={() => { const was = doubleBooking; setDoubleBooking(null); save({ post: was.post, confirmDoubleBooking: true }); }} />
    </>
  );
}

function Row({ label, paise, strong = false }) {
  return (
    <div className={`flex justify-between gap-2 py-0.5 ${strong ? 'border-t border-slate-100 pt-1 font-bold text-[#1D1D1F]' : 'text-slate-600'}`}>
      <span>{label}</span><span className="tabular-nums">{gaFormatINR(paise ?? 0)}</span>
    </div>
  );
}
