// SalesOrderForm: one sales order, new or kept (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-design.md §8.6; plan
// docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 20). Props:
//
//   <SalesOrderForm book={book} can={can} orderId={an order's id, or null for a new one} onSaved={id => …} onClose={() => …} />
//
// The customer's PO as the book keeps it: the party (a customer's ledger, fixed once saved), the order number (the customer's PO number —
// one the party has sent before asks to confirm), the order and due dates, our reference, the payment terms and a narration; and its lines,
// each an ERP item (trade/ItemPicker, the party's products first) with its quantity, unit, UQC, rate, amount, HSN/SAC, the GST rate the
// rule gives on the order date (shown only: an order never posts) and its due date (the order's when blank). A kept line shows what is
// billed on it (posted invoices), on drafts (invoices not yet posted), closed short and still pending.
//
//   GET  /general-accounting/sales-orders/:id           { order, lines (each with its figures), shown_status }
//   POST /general-accounting/sales-orders               a new order;  PUT /general-accounting/sales-orders/:id  a change to an open one;
//                                                       both answer { order: { order, lines, shown_status }, warnings }
//   POST …/:id/close { reason, line_id? } (CloseShortDialog) · POST …/:id/reopen { reason, line_id? } · POST …/:id/cancel { reason }
//
// Keys (scope 'Sales order'): Ctrl+A saves, Alt+N adds a line, Alt+X closes short (a line or the whole order), Esc goes back to the list —
// asking first when something typed is not saved. A closed or cancelled order is shown, not edited; a closed one reopens with a reason, as
// does a line closed short. One that nothing has billed can be cancelled, with a reason. A login without `enter` sees the order only.
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Plus, Trash2 } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, ConfirmDialog, Field, Input, PageHeader, Textarea, useToast } from '../../ui.jsx';
import LedgerPicker, { useBookLedgers } from '../LedgerPicker.jsx';
import { ReasonDialog } from '../VoucherDetail.jsx';
import useNoAnswer from '../useNoAnswer.js';
import { dayOf } from '../../../lib/dayOf.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaArapLineValue } from '../../../lib/general-accounting/arap.js';
import { gaDateText } from '../../../lib/general-accounting/voucher.js';
import KeyBar from '../shell/KeyBar.jsx';
import { ArapSection, ToneChip, useArapContext, useArapTaxLists } from '../arap/ArapParts.jsx';
import ItemPicker from './ItemPicker.jsx';
import CloseShortDialog from './CloseShortDialog.jsx';

const STATUS = Object.freeze({ open: ['Open', 'info'], billed: ['Billed', 'good'], closed: ['Closed short', 'warn'], cancelled: ['Cancelled', 'neutral'] });
let seed = 0;
const blankLine = () => ({ key: ++seed, id: null, item: null, description: '', qty: '', unit: '', uqc: '', rate: '', hsn_sac: '', due_date: '' });
const textOf = v => (v == null ? '' : String(v));
const qtyText = e3 => String(Math.round(e3 ?? 0) / 1000);

function blankState(date) {
  return { party_ledger_id: null, order_no: '', order_date: date, due_date: '', our_ref: '', payment_terms: '', narration: '', lines: [blankLine()] };
}

// The form's state from the server's view of an order.
function stateOf(view) {
  const o = view.order;
  return {
    party_ledger_id: o.party_ledger_id, order_no: textOf(o.order_no), order_date: textOf(o.order_date), due_date: textOf(o.due_date), our_ref: textOf(o.our_ref),
    payment_terms: textOf(o.payment_terms), narration: textOf(o.narration),
    lines: view.lines.map(l => ({
      key: ++seed, id: l.id, item: { source: l.item_source, id: l.item_id, code: l.item_code ?? null, name: l.item_name, party_code: l.party_item_code ?? null },
      description: textOf(l.description), qty: textOf(l.qty), unit: textOf(l.unit), uqc: textOf(l.uqc), rate: textOf(l.rate), hsn_sac: textOf(l.hsn_sac),
      due_date: textOf(l.due_date),
    })),
  };
}

// What is sent: the header, and every line that holds an item or a quantity (a blank last line is left out).
function bodyOf(state, bookId) {
  const blank = v => (String(v ?? '').trim() ? String(v).trim() : null);
  return {
    book_id: bookId, party_ledger_id: state.party_ledger_id, order_no: state.order_no.trim(), order_date: state.order_date || null, due_date: state.due_date || null,
    our_ref: blank(state.our_ref), payment_terms: blank(state.payment_terms), narration: blank(state.narration),
    lines: state.lines.filter(l => l.item || String(l.qty).trim()).map(l => ({
      ...(l.id ? { id: l.id } : {}), item: l.item ? { source: l.item.source, id: l.item.id } : null, qty: String(l.qty).trim(), rate: String(l.rate).trim(),
      description: blank(l.description), unit: blank(l.unit), uqc: blank(l.uqc), hsn_sac: blank(l.hsn_sac), due_date: l.due_date || null,
    })),
  };
}

// The first thing the server would refuse that the form can say at once, or null.
function problemOf(body) {
  if (body.party_ledger_id == null) return 'Choose the customer.';
  if (!body.order_no) return "Give the order number: the customer's PO number.";
  if (!body.order_date) return 'Give the order date.';
  if (!body.lines.length) return 'Add a line: an item and its quantity.';
  const bad = body.lines.findIndex(l => !l.item || !l.qty);
  return bad >= 0 ? `Line ${bad + 1}: ${body.lines[bad].item ? 'give the quantity ordered' : 'choose the item'}.` : null;
}

export default function SalesOrderForm({ book, can, orderId = null, onSaved, onClose }) {
  const toast = useToast();
  const noAnswer = useNoAnswer();
  const [view, setView] = useState(null);                    // the server's view of a kept order
  const [failed, setFailed] = useState(false);
  const [state, setState] = useState(() => blankState(dayOf(new Date())));
  const [busy, setBusy] = useState(false);
  const [duplicate, setDuplicate] = useState(null);          // the server's question when the PO number is the party's already
  const [closing, setClosing] = useState(null);              // { lineId } while CloseShortDialog is up
  const [asking, setAsking] = useState(null);                // { kind: 'reopen' | 'cancel', lineId? } while a reason is asked
  const [leaving, setLeaving] = useState(false);
  const loaded = orderId == null || view != null;
  const set = patch => setState(s => ({ ...s, ...patch }));
  const setLine = (key, patch) => setState(s => ({ ...s, lines: s.lines.map(l => (l.key === key ? { ...l, ...patch } : l)) }));
  const addLine = () => setState(s => ({ ...s, lines: [...s.lines, blankLine()] }));
  const dropLine = key => setState(s => ({ ...s, lines: s.lines.length > 1 ? s.lines.filter(l => l.key !== key) : [blankLine()] }));

  // ── The order, read; and taken again from every answer that carries it ────────────────────
  const clean = useRef(null);
  const take = v => {
    const next = stateOf(v);
    setView(v);
    setState(next);
    clean.current = JSON.stringify(bodyOf(next, book.id));
  };
  useEffect(() => {
    if (orderId == null) return undefined;
    let live = true;
    setFailed(false);
    api.get(`/general-accounting/sales-orders/${orderId}`).then(v => { if (live) take(v); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [orderId]);   // eslint-disable-line react-hooks/exhaustive-deps
  const bodyText = JSON.stringify(bodyOf(state, book.id));
  if (clean.current === null && orderId == null) clean.current = bodyText;
  const dirty = loaded && bodyText !== clean.current;

  // ── What the pickers offer ────────────────────────────────────────────────────────────────
  const { ledgers, add: addLedger } = useBookLedgers(book.id);
  const { ctx } = useArapContext(book.id);
  const customers = useMemo(() => new Set((ctx?.parties ?? []).filter(p => p.side === 'receivable').map(p => p.id)), [ctx]);
  const partyLedgers = useMemo(() => (ledgers == null || ctx == null ? null
    : ledgers.filter(l => customers.has(l.id) || l.id === state.party_ledger_id)), [ledgers, ctx, customers, state.party_ledger_id]);
  const taxLists = useArapTaxLists(book.id);
  const hsnOf = code => taxLists.hsn.find(h => h.code === String(code ?? '').replace(/[\s.]/g, '')) ?? null;

  const status = view?.shown_status ?? 'open';
  const kept = view?.order ?? null;
  const editable = can('enter') && (kept == null || kept.status === 'open');
  const savedLine = id => view?.lines.find(l => l.id === id) ?? null;
  // The GST a line shows: the rate the server stamped at the save while its HSN/SAC is unchanged, else today's rate of the code typed.
  const gstOf = l => {
    const saved = l.id ? savedLine(l.id) : null;
    if (saved && textOf(saved.hsn_sac) === l.hsn_sac.trim() && saved.gst_rate != null) return `${Number(saved.gst_rate)}%`;
    const h = hsnOf(l.hsn_sac);
    return h?.rate_today != null ? `${Number(h.rate_today)}% today` : '—';
  };
  const amountOf = l => gaArapLineValue(String(l.qty).trim(), String(l.rate).trim() || '0');
  const total = state.lines.reduce((sum, l) => sum + (amountOf(l) ?? 0), 0);
  const pendingLines = (view?.lines ?? []).filter(l => (l.pending_e3 ?? 0) > 0);
  const billedAny = (view?.lines ?? []).some(l => (l.billed_e3 ?? 0) > 0);

  // ── Saving ───────────────────────────────────────────────────────────────────────────────
  const save = async (confirmDuplicate = false) => {
    if (busy || !editable) return;
    if (kept != null && !dirty) { toast.info('Nothing has changed on the order.'); return; }
    const body = bodyOf(state, book.id);
    const problem = problemOf(body);
    if (problem) { toast.error(problem); return; }
    setBusy(true);
    try {
      const sent = confirmDuplicate ? { ...body, confirm_duplicate: true } : body;
      const out = orderId == null ? await api.post('/general-accounting/sales-orders', sent) : await api.put(`/general-accounting/sales-orders/${orderId}`, sent);
      toast.success(`Order ${out.order.order.order_no} saved`);
      for (const w of out.warnings ?? []) toast.info(w.message);
      if (orderId == null) { clean.current = bodyText; onSaved(out.order.order.id); } else take(out.order);
    } catch (e) {
      if (e?.data?.code === 'GA_ORDER_DUPLICATE') setDuplicate(e.message);
      else noAnswer(e);
    } finally { setBusy(false); }
  };
  // A close, reopen or cancel answers the order as it now stands.
  const done = out => {
    for (const w of out.warnings ?? []) toast.info(w.message);
    take(out.order);
  };
  const ask = async reason => {
    const { kind, lineId } = asking;
    try {
      const out = await api.post(`/general-accounting/sales-orders/${orderId}/${kind}`, { reason, ...(lineId ? { line_id: lineId } : {}) });
      toast.success(kind === 'cancel' ? `Order ${kept.order_no} cancelled` : lineId ? 'Line reopened' : `Order ${kept.order_no} reopened`);
      setAsking(null);
      done(out);
    } catch (e) { noAnswer(e); }
  };
  const leave = () => { if (dirty) setLeaving(true); else onClose(); };

  // ── Keys ─────────────────────────────────────────────────────────────────────────────────
  const overlay = duplicate != null || closing != null || asking != null || leaving;
  const keys = [
    { key: 'Ctrl+A', label: 'Save', run: () => save(), inInputs: true, bar: true, primary: true, when: () => editable && !overlay },
    { key: 'Alt+N', label: 'Add a line', run: addLine, inInputs: true, bar: true, when: () => editable && !overlay },
    { key: 'Alt+X', label: 'Close short', run: () => setClosing({ lineId: null }), inInputs: true, bar: true,
      when: () => can('enter') && kept?.status === 'open' && pendingLines.length > 0 && !dirty && !overlay },
    { key: 'Esc', label: 'Back to the list', run: leave, bar: true, when: () => !overlay },
  ];
  useGaHotkeys(keys, { scope: 'Sales order' });

  if (failed) {
    return (
      <div className="py-16 text-center text-sm text-slate-500">
        The order could not be read. <button type="button" className="font-semibold text-brand-600 hover:underline" onClick={onClose}>Back to the list</button>
      </div>
    );
  }
  if (!loaded) return <p className="py-16 text-center text-sm text-slate-400">Reading the order…</p>;

  const [statusLabel, statusTone] = STATUS[status] ?? [status, 'neutral'];
  const header = kept ? (
    <span className="flex flex-wrap items-center gap-2">{`Sales order ${kept.order_no}`}<ToneChip tone={statusTone}>{statusLabel}</ToneChip></span>
  ) : 'A new sales order';
  const subtitle = kept
    ? `${kept.party_name} · ordered ${gaDateText(kept.order_date)}${kept.status !== 'open' && kept.status_reason ? ` · ${kept.status === 'closed' ? 'closed' : 'cancelled'}: ${kept.status_reason}` : ''}`
    : "The customer's PO: what they ordered, at what rate, and by when.";
  const actions = (
    <div className="flex flex-wrap gap-2">
      <Button variant="ghost" onClick={leave}><ArrowLeft className="h-4 w-4" />Sales orders</Button>
      {can('enter') && kept?.status === 'closed' && <Button variant="secondary" onClick={() => setAsking({ kind: 'reopen' })}>Reopen</Button>}
      {can('enter') && kept && kept.status !== 'cancelled' && !billedAny && <Button variant="secondary" onClick={() => setAsking({ kind: 'cancel' })}>Cancel the order</Button>}
    </div>
  );

  return (
    <div>
      <PageHeader title={header} subtitle={subtitle} actions={actions} />
      <ArapSection title="The order">
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Customer" required className="sm:col-span-2">
            <LedgerPicker bookId={book.id} ledgers={partyLedgers} value={state.party_ledger_id} disabled={!editable || kept != null} data-af="party"
              canCreate={can('ledger')} onCreated={addLedger} placeholder="Choose the customer…" onChange={id => set({ party_ledger_id: id })} />
          </Field>
          <Field label="Order no. (the customer's PO)" required>
            <Input value={state.order_no} disabled={!editable} onChange={e => set({ order_no: e.target.value })} />
          </Field>
          <Field label="Order date" required><Input type="date" value={state.order_date} disabled={!editable} onChange={e => set({ order_date: e.target.value })} /></Field>
          <Field label="Due by"><Input type="date" value={state.due_date} disabled={!editable} onChange={e => set({ due_date: e.target.value })} /></Field>
          <Field label="Our reference"><Input value={state.our_ref} disabled={!editable} onChange={e => set({ our_ref: e.target.value })} /></Field>
          <Field label="Payment terms" className="sm:col-span-3"><Input value={state.payment_terms} disabled={!editable} onChange={e => set({ payment_terms: e.target.value })} /></Field>
        </div>
      </ArapSection>

      <ArapSection title="Lines" className="mt-4" aside={editable ? <button type="button" className="text-xs font-semibold text-brand-600 hover:underline" onClick={addLine}>Add a line (Alt+N)</button> : null}>
        <div className="grid gap-3">
          {state.lines.map((l, i) => {
            const saved = l.id ? savedLine(l.id) : null;
            const amount = amountOf(l);
            return (
              <div key={l.key} className="rounded-2xl border border-slate-200/80 px-3 py-2">
                <div className="grid items-end gap-2 sm:grid-cols-12">
                  <div className="sm:col-span-4">
                    <Field label={`Line ${saved?.line_no ?? i + 1}: item`}>
                      <ItemPicker bookId={book.id} party={state.party_ledger_id} side="sales" value={l.item} disabled={!editable} data-af="item"
                        onChange={(item, fill) => setLine(l.key, {
                          item, hsn_sac: fill?.hsn_sac ?? l.hsn_sac, unit: fill?.unit ?? l.unit, uqc: fill?.uqc ?? l.uqc,
                        })} />
                    </Field>
                  </div>
                  <Field label="Qty" className="sm:col-span-1"><Input inputMode="decimal" className="text-right" value={l.qty} disabled={!editable} onChange={e => setLine(l.key, { qty: e.target.value })} /></Field>
                  <Field label="Unit" className="sm:col-span-1"><Input value={l.unit} disabled={!editable} onChange={e => setLine(l.key, { unit: e.target.value })} /></Field>
                  <Field label="UQC" className="sm:col-span-1"><Input value={l.uqc} disabled={!editable} onChange={e => setLine(l.key, { uqc: e.target.value.toUpperCase() })} /></Field>
                  <Field label="Rate" className="sm:col-span-1"><Input inputMode="decimal" className="text-right" value={l.rate} disabled={!editable} onChange={e => setLine(l.key, { rate: e.target.value })} /></Field>
                  <div className="sm:col-span-1 pb-2 text-right text-sm font-semibold tabular-nums">{amount == null ? '—' : gaFormatINR(amount)}</div>
                  <Field label="HSN/SAC" className="sm:col-span-1"><Input value={l.hsn_sac} disabled={!editable} onChange={e => setLine(l.key, { hsn_sac: e.target.value })} /></Field>
                  <div className="sm:col-span-1 pb-2 text-xs text-slate-500" title="The GST the rule gives (shown only: an order never posts)">GST {gstOf(l)}</div>
                  <div className="flex items-end gap-1 sm:col-span-1">
                    {editable && <Button variant="ghost" size="sm" aria-label={`Remove line ${i + 1}`} onClick={() => dropLine(l.key)}><Trash2 className="h-4 w-4" /></Button>}
                  </div>
                </div>
                <div className="mt-2 grid items-end gap-2 sm:grid-cols-12">
                  <Field label="Line text" className="sm:col-span-6"><Input value={l.description} disabled={!editable} onChange={e => setLine(l.key, { description: e.target.value })} placeholder="What prints under the item (optional)" /></Field>
                  <Field label="Due by" className="sm:col-span-2"><Input type="date" value={l.due_date} disabled={!editable} onChange={e => setLine(l.key, { due_date: e.target.value })} /></Field>
                  {saved && (
                    <div className="sm:col-span-4 flex flex-wrap items-center gap-x-3 gap-y-1 pb-2 text-xs tabular-nums text-slate-600">
                      <span>Billed <b>{qtyText(saved.billed_e3)}</b></span>
                      <span>On drafts <b>{qtyText(saved.drafts_e3)}</b></span>
                      <span>Closed <b>{qtyText(saved.closed_e3)}</b></span>
                      <span className={saved.pending_e3 > 0 ? 'text-[#0064D2]' : ''}>Pending <b>{qtyText(saved.pending_e3)}</b></span>
                      {saved.over_e3 > 0 && <span className="text-amber-700">Billed over by {qtyText(saved.over_e3)}</span>}
                    </div>
                  )}
                </div>
                {saved && saved.closed_e3 > 0 && (
                  <p className="mt-1 text-[11px] text-amber-700">
                    Closed short{saved.closed_reason ? `: ${saved.closed_reason}` : ''}{saved.closed_by ? ` (${saved.closed_by})` : ''}.
                    {can('enter') && kept?.status === 'open' && !dirty && (
                      <button type="button" className="ml-2 font-semibold text-brand-600 hover:underline" onClick={() => setAsking({ kind: 'reopen', lineId: saved.id })}>Reopen the line</button>
                    )}
                  </p>
                )}
                {saved && saved.pending_e3 > 0 && can('enter') && kept?.status === 'open' && !dirty && (
                  <button type="button" className="mt-1 text-[11px] font-semibold text-brand-600 hover:underline" onClick={() => setClosing({ lineId: saved.id })}>Close this line short</button>
                )}
              </div>
            );
          })}
          {editable && (
            <button type="button" onClick={addLine} className="flex items-center gap-1 self-start text-xs font-semibold text-brand-600 hover:underline">
              <Plus className="h-3.5 w-3.5" />Add a line
            </button>
          )}
          <div className="text-right text-sm">Order value <b className="tabular-nums">{gaFormatINR(total)}</b> <span className="text-[11px] text-slate-400">before tax</span></div>
        </div>
      </ArapSection>

      <ArapSection title="Narration" className="mt-4">
        <Textarea value={state.narration} disabled={!editable} onChange={e => set({ narration: e.target.value })} />
      </ArapSection>

      {editable && (
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" onClick={leave}>Back</Button>
          <Button onClick={() => save()} disabled={busy || (kept != null && !dirty)}>{busy ? 'Saving…' : kept ? 'Save the changes (Ctrl+A)' : 'Save the order (Ctrl+A)'}</Button>
        </div>
      )}
      <KeyBar bindings={keys} />

      {duplicate != null && (
        <ConfirmDialog open title="The same PO again?" message={duplicate} confirmLabel="Save it anyway"
          onClose={() => setDuplicate(null)} onConfirm={() => { setDuplicate(null); save(true); }} />
      )}
      {closing && kept && (
        <CloseShortDialog order={kept} lines={view.lines} lineId={closing.lineId} onClose={() => setClosing(null)}
          onDone={out => { setClosing(null); done(out); }} />
      )}
      {asking && (
        <ReasonDialog title={asking.kind === 'cancel' ? `Cancel order ${kept.order_no}` : asking.lineId ? 'Reopen the line' : `Reopen order ${kept.order_no}`}
          intro={asking.kind === 'cancel' ? 'Nothing has billed this order. A cancelled order stays cancelled; its number can be used again.'
            : asking.lineId ? 'What was closed short on the line is pending again.' : "The lines the order's close closed are pending again, and the order is open. A line closed short on its own before stays closed: reopen it on its line."}
          confirmLabel={asking.kind === 'cancel' ? 'Cancel the order' : 'Reopen'} label="Why?" onSubmit={ask} onClose={() => setAsking(null)} />
      )}
      {leaving && (
        <ConfirmDialog open title="Leave without saving?" message="What was typed on this order is not saved." confirmLabel="Leave" danger
          onClose={() => setLeaving(false)} onConfirm={() => { setLeaving(false); onClose(); }} />
      )}
    </div>
  );
}
