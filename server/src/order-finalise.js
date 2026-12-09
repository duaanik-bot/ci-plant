// Order finalised (owner, 12 Nov 2026: "Once the order is finalised with the customer, we need a button to finalise
// the order … If that is the new die then we will be [mailing] our company, mppchd@gmail.com, saying that these orders
// have been finalised at these and these rates … these are the prices that have been given for these output sizes and
// these are the die lines … in the form of a table … the price … pre-filled but still editable … it needs to be
// mentioned what the loss is where we have booked this order"). Spec: docs/superpowers/specs/2026-11-13-order-finalised-design.md
//
//   orderLine    one item of the order: the enquiry, its costing and the quotation it was quoted on, with the person's
//                edits (quantity, rate, new die) — the margin or loss a carton and on the order, the output sheet, ups,
//                board, art details and KLD
//   orderTotals  the order's value, its loss (the lines below cost) and how many new dies
//   orderMail    the order sheet for the team at the company mailbox: rates, never a cost, margin or loss (those stay
//                in CI Plant, as everywhere on the desk)
// Pure: no database, no clock (the date comes in).
import { num, quantityBreaks, computeCosting, inputsAt, STYLES } from './costing-engine.js';
import { HOUSE_RULES } from '../../client/src/lib/costingRules.js';
import { ceilPaise, sizeText } from './enquiry-desk.js';

// A saved costing keeps its figures, not the New die tick: the new-die process charge is how it shows.
export const NEW_DIE_PROCESS = HOUSE_RULES.process_new_die;
export const newDieFromInputs = inputs => num(inputs?.process) >= NEW_DIE_PROCESS;

const r2 = x => Math.round(x * 100) / 100;
const r4 = x => Math.round(x * 10000) / 10000;
const why = text => Object.assign(new Error(text), { why: text, status: 400 });
const artOf = e => [
  num(e.colours) > 0 ? `${num(e.colours)} colour${num(e.colours) === 1 ? '' : 's'}` : null, e.coating || null, e.specs || null,
].filter(Boolean).join(', ') || null;

// ── Where the loss sits (owner, 9 Dec 2026: "when I am finalising an order at a lower rate, along with the number … give me
// your analysis of loss, in which areas we have to compromise; it should not be more than 2 lines, I should also be able to
// change the key lines"). Two lines at most, from the costing at the order's quantity: what the rate gives up against our
// cost (or against the price we costed), then the heads that would have to give — the board's rate a kg it needs, the next
// biggest head's cut a carton, and whether a bigger run would carry the rate. Null when the rate is at or over the costed
// quote. Kept with the order line (loss_note); the person may rewrite it in the panel. Stays in CI Plant: never mailed.
const rs = (x, dp = 2) => `₹${(Math.round(x * 10 ** dp) / 10 ** dp).toFixed(dp)}`;
const pct = x => `${Math.round(x)}%`;
const qtyWords = n => Math.round(n).toLocaleString('en-IN');
const HEADS = [['board', 'board'], ['print', 'printing'], ['coat', 'coating'], ['dp', 'die & pasting'], ['process', 'process charge']];
export const LOSS_NOTE_MAX = 400;
export const cleanNote = t => String(t ?? '').replace(/\r/g, '').split('\n').map(x => x.trim()).filter(Boolean).slice(0, 2).join('\n').slice(0, LOSS_NOTE_MAX);

export function lossNote(inputs, qty, rate) {
  if (!inputs || !(qty > 0) || !(rate > 0)) return null;
  const r = computeCosting(inputsAt(inputs, qty));
  if (!r.ok) return null;
  const cost = r.cost_per_unit, quote = r.quote_per_unit;
  if (rate >= quote - 0.005) return null;
  const gap = cost - rate;                          // > 0: a loss a carton
  if (gap <= 0) {
    const kept = rate - cost;
    return cleanNote(`Booked at ${rs(rate)}: ${rs(quote - rate)} a carton under the ${rs(quote)} we costed, still ${rs(kept)} (${pct(kept / rate * 100)}) over our cost of ${rs(cost, 3)}.\n`
      + `No loss: only the margin is given up; board, printing and the rest stay as costed.`);
  }
  const lost = gap * qty;
  const one = `Booked at ${rs(rate)}: ${rs(gap, 3)} a carton (${pct(gap / cost * 100)}) under our cost of ${rs(cost, 3)}, ₹${qtyWords(lost)} lost on ${qtyWords(qty)} cartons.`;
  // a rupee off a head saves more once P&F and misc ride on it
  const p = r.parts, load = p.subtotal > 0 ? p.net / p.subtotal : 1;
  const cut = lost / load;                           // what the heads (before P&F and misc) must give between them
  const heads = HEADS.map(([k, label]) => ({ k, label, amount: num(p[k]) || 0 })).filter(h => h.amount > 0).sort((a, b) => b.amount - a.amount);
  const asks = [];
  for (const h of heads.slice(0, 2)) {
    const share = pct(h.amount / p.subtotal * 100);
    if (cut >= h.amount) continue;              // this head alone cannot carry it
    if (h.k === 'board' && num(inputs.board_rate) > 0) {
      const kg = num(inputs.board_rate) * (1 - cut / h.amount);
      asks.push(`board at ${rs(kg)} a kg instead of ${rs(num(inputs.board_rate))} (board is ${share} of cost)`);
    } else asks.push(`${h.label} ${rs(h.amount / qty, 3)} → ${rs((h.amount - cut) / qty, 3)} a carton`);
  }
  // a bigger run: the quantity at which our cost meets the rate, if double or five times the run gets there
  let run = '';
  for (const m of [2, 5]) {
    const b = quantityBreaks(inputs, [qty * m])[0];
    if (b?.ok && b.cost_per_unit <= rate) { run = `; or a run of ${qtyWords(qty * m)}, where our cost is ${rs(b.cost_per_unit, 3)}`; break; }
  }
  const two = asks.length ? `To recover it: ${asks.join(', or ')}${run}.` : `To recover it: no single head carries it${run}.`;
  return cleanNote(`${one}\n${two}`);
}

// `quotationLine` = the item's line on the customer's quotation ({ qty, rate }), when it was quoted.
// `edits` = { qty, rate, new_die } as the person left them in the panel; a missing quantity or rate is refused.
export function orderLine(e, { inputs = null, quotationLine = null, kld = null, edits = null } = {}) {
  const asked = (e.quantities || []).map(Number).filter(q => q > 0);
  let qty = num(quotationLine?.qty) > 0 ? num(quotationLine.qty) : asked[0] || (num(inputs?.qty) > 0 ? num(inputs.qty) : null);
  if (edits && edits.qty !== undefined && edits.qty !== null) {
    const q = Math.round(num(edits.qty));
    if (!(q > 0)) throw why('a quantity is needed');
    qty = q;
  }
  const b = inputs && qty ? quantityBreaks(inputs, [qty])[0] : null;
  // the costing's own cost a carton (before its margin): the line under which this rate loses money
  const rawCost = b?.ok ? b.cost_per_unit : null;
  const finals = Array.isArray(e.final_prices) ? e.final_prices : [];
  const f = finals.find(x => Number(x.qty) === qty);
  // Our final given rate first (owner, 21 Nov 2026: "pre-autofill my final given rates"): the latest price set for this
  // quantity — a revised one after a counter included — then the quotation's rate, then the costing's quote.
  let rate = num(f?.final) > 0 ? num(f.final)
    : num(quotationLine?.rate) > 0 ? num(quotationLine.rate)
      : b?.ok ? ceilPaise(b.quote_per_unit) : null;
  if (edits && edits.rate !== undefined && edits.rate !== null) {
    const v = r2(num(edits.rate) || 0);
    if (!(v > 0)) throw why('a rate a carton is needed');
    rate = v;
  }
  const counter = (Array.isArray(e.counter) ? e.counter : []).find(x => Number(x.qty) === qty);
  const gap = rawCost != null && rate != null ? rate - rawCost : null;
  return {
    enquiry_id: e.id ?? null,
    enquiry_no: e.enquiry_no || null,
    product: e.product_name || '',
    size: e.size_text ? sizeText(e.size_text) : null,
    style: e.style ? (STYLES[e.style] || e.style) : null,
    art: artOf(e),
    board: e.board || null,
    gsm: num(inputs?.gsm) > 0 ? num(inputs.gsm) : num(e.gsm) > 0 ? num(e.gsm) : null,
    qty,
    rate,
    value: rate != null && qty ? r2(rate * qty) : null,
    cost: rawCost != null ? r4(rawCost) : null,
    margin: gap != null ? r4(gap) : null,
    margin_total: gap != null && qty ? r2(gap * qty) : null,
    sheet: num(inputs?.sheet_l) > 0 && num(inputs?.sheet_w) > 0 ? { l: num(inputs.sheet_l), w: num(inputs.sheet_w) } : null,
    ups: num(inputs?.ups) > 0 ? num(inputs.ups) : null,
    new_die: edits && typeof edits.new_die === 'boolean' ? edits.new_die : newDieFromInputs(inputs),
    kld: num(kld?.rev) > 0 ? { rev: num(kld.rev), size_id: kld.size_id ?? null } : null,
    quoted: num(quotationLine?.rate) > 0 ? num(quotationLine.rate) : null,
    final: num(f?.final) > 0 ? num(f.final) : null,
    counter: num(counter?.theirs) > 0 ? num(counter.theirs) : null,
    // where the loss sits: the person's two lines when they rewrote them, else CI Plant's (lossNote)
    loss_note: edits && typeof edits.note === 'string' ? (cleanNote(edits.note) || null) : lossNote(inputs, qty, rate),
    ...(edits && typeof edits.note === 'string' ? { loss_note_by: 'person' } : {}),
    // its rate to be taken from the customer's sales order once it is in (owner, 21 Nov 2026) — the rate above stands till then
    ...(edits?.so_auto ? { rate_from_so: true } : {}),
  };
}

export function orderTotals(lines) {
  let total = 0, loss = 0, atLoss = 0, newDies = 0;
  for (const l of lines || []) {
    total += num(l.value) || 0;
    if (num(l.margin_total) < 0) { loss += -num(l.margin_total); atLoss++; }
    if (l.new_die) newDies++;
  }
  return { total: r2(total), loss: r2(loss), items_at_loss: atLoss, new_dies: newDies };
}

// ── the order sheet for the team ──────────────────────────────────────────────────────────────────
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const plain = n => Math.round(num(n) || 0).toLocaleString('en-IN');
const rate2 = n => `₹${(num(n) || 0).toFixed(2)}`;
const sheetText = l => (l.sheet ? `${l.sheet.l} × ${l.sheet.w} in` : '—');
const boardText = l => [l.board, l.gsm ? `${l.gsm} GSM` : null].filter(Boolean).join(', ') || '—';
const dieText = l => (l.new_die ? 'NEW DIE' : 'Existing die');
const kldText = l => (l.kld ? `KLD rev ${l.kld.rev} attached (one carton + whole output)` : 'KLD not drawn yet');
const istDate = d => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(d));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// `again` (owner, 21 Nov 2026: "we should be able to send even those mails which are already finalised"): the same sheet sent
// once more, said so in the subject. A line whose sales order's rate was taken in carries it beside the rate finalised.
export function orderMail({ order_no, customer, quotation_no = null, lines, by, at, again = false }) {
  const n = lines.length;
  const dies = lines.filter(l => l.new_die).length;
  const subject = `Order finalised — ${customer || 'customer'} — ${plural(n, 'item')}${dies ? `, ${plural(dies, 'new die')}` : ''} — ${order_no}${again ? ' (sent again)' : ''}`;
  const so = lines.some(l => l.actual_rate != null);
  const head = [`Customer: ${customer || '—'}`, quotation_no ? `Quotation: ${quotation_no}` : null, `Finalised by ${by || '—'} on ${istDate(at)}`]
    .filter(Boolean).join(' · ');
  const ask = dies
    ? 'Please arrange the dies accordingly: the new dies are marked NEW DIE, and their KLDs (die lines) are attached where drawn: the one carton and the whole output sheet.'
    : 'For your planning: these items run on existing dies.';
  const intro = `The orders below have been finalised with ${customer || 'the customer'} at these rates. ${ask}`;

  const text = [
    `Order finalised — ${order_no}`, head, '', intro, '',
    ...lines.flatMap((l, i) => [
      `${i + 1}. ${l.product}${l.size ? ` — ${l.size} mm` : ''}${l.style ? `, ${l.style}` : ''}`,
      `   Art: ${l.art || '—'}`,
      `   Quantity ${plain(l.qty)} · Rate ${rate2(l.rate)} a carton · Value ₹${plain(l.value)}`,
      ...(l.actual_rate != null ? [`   Sales order ${l.actual_po || ''}: ${plain(l.actual_qty)} at ${rate2(l.actual_rate)} a carton`] : []),
      `   Output sheet ${sheetText(l)} · ${l.ups ? `${l.ups} ups` : 'ups —'} · Board ${boardText(l)}`,
      `   ${dieText(l)} · ${kldText(l)}`,
      '',
    ]),
    `— ${by || 'CI Plant'}, via CI Plant`,
  ].join('\n');

  const th = s => `<th style="border:1px solid #94a3b8;padding:5px 7px;background:#eef2f7;text-align:left;white-space:nowrap">${esc(s)}</th>`;
  const td = (s, extra = '') => `<td style="border:1px solid #cbd5e1;padding:5px 7px;vertical-align:top${extra}">${esc(s)}</td>`;
  const right = ';text-align:right;white-space:nowrap';
  const rows = lines.map((l, i) => `<tr>${[
    td(i + 1),
    `<td style="border:1px solid #cbd5e1;padding:5px 7px;vertical-align:top"><b>${esc(l.product)}</b>${l.enquiry_no ? `<br><span style="color:#64748b">${esc(l.enquiry_no)}</span>` : ''}</td>`,
    td([l.size ? `${l.size} mm` : null, l.style].filter(Boolean).join(', ') || '—'),
    td(l.art || '—'),
    td(plain(l.qty), right),
    td(rate2(l.rate), right),
    ...(so ? [td(l.actual_rate != null ? `${plain(l.actual_qty)} @ ${rate2(l.actual_rate)} (${l.actual_po || 'SO'})` : '—', ';white-space:nowrap')] : []),
    td(`₹${plain(l.value)}`, right),
    td(sheetText(l), ';white-space:nowrap'),
    td(l.ups ?? '—', right),
    td(boardText(l)),
    l.new_die ? `<td style="border:1px solid #cbd5e1;padding:5px 7px;vertical-align:top;font-weight:bold;color:#b91c1c">NEW DIE</td>` : td('Existing die'),
    td(kldText(l)),
  ].join('')}</tr>`).join('');
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#0f172a">
<p style="font-size:15px"><b>Order finalised — ${esc(order_no)}</b><br><span style="color:#475569">${esc(head)}</span></p>
<p>${esc(intro)}</p>
<table cellspacing="0" cellpadding="0" style="border-collapse:collapse;font-size:12px">
<tr>${['#', 'Product', 'Size', 'Art details', 'Quantity', 'Rate a carton', ...(so ? ['Sales order'] : []), 'Value', 'Output sheet', 'Ups', 'Board', 'Die', 'KLD'].map(th).join('')}</tr>
${rows}
</table>
<p style="color:#475569">— ${esc(by || 'CI Plant')}, via CI Plant</p>
</div>`;
  return { subject, text, html };
}

// ── The sales order, against the order finalised (owner, 21 Nov 2026: "an option to check the rates with the sales order
// so that, once the sales order comes, it can track it and fill the actual rates … but still keep it finalised") ──────────
// A product's name as both sides spell it: case, spaces and punctuation ignored ("CARTON(10X15)SALES" = "CARTON (10X15) SALES").
export const productKey = name => String(name || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
// A customer as the desk names it against the Customer Master: the first word ("Swiss Garnier" → both Swiss Garnier masters).
export const customerWord = name => (String(name || '').trim().split(/\s+/)[0] || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// Each line of a finalised order matched to a sales-order line: the same product (by name), the newest sales order first.
// `soLines`: [{ order_id, po_number, po_date, line_id, product, qty, rate, customer, created_at }]. A sales-order line is
// used once. Answers one entry per order line: what was finalised, the sales order's line (or null), and the difference.
export function matchSalesOrder(orderLines = [], soLines = []) {
  const used = new Set();
  const newest = [...soLines].sort((a, b) => String(b.created_at || b.po_date || '').localeCompare(String(a.created_at || a.po_date || '')) || b.line_id - a.line_id);
  return orderLines.map(l => {
    const k = productKey(l.product);
    const hit = k.length >= 6 ? newest.find(s => !used.has(s.line_id) && productKey(s.product) === k) : null;
    if (hit) used.add(hit.line_id);
    const rate = num(l.rate), soRate = hit ? num(hit.rate) : null;
    return {
      enquiry_id: l.enquiry_id ?? null, enquiry_no: l.enquiry_no || null, product: l.product, qty: num(l.qty), rate,
      so: hit ? { order_id: hit.order_id, po_number: hit.po_number, po_date: hit.po_date, line_id: hit.line_id, customer: hit.customer, qty: num(hit.qty), rate: soRate } : null,
      rate_diff: hit && rate != null && soRate != null ? r2(soRate - rate) : null,
      qty_diff: hit ? num(hit.qty) - num(l.qty) : null,
    };
  });
}
// The order's lines with the sales order's actual rate and quantity beside the finalised ones (never replacing them): the
// order stays finalised at its rate; `actual_*` and the margin at the actual rate are what the sales order says. `matched` is
// matchSalesOrder's answer for these same lines, in their order; `pick` = the line indexes to take (all found when null) —
// the whole batch, or row by row (owner, 21 Nov 2026).
export function withActuals(orderLines = [], matched = [], { pick = null } = {}) {
  const chosen = pick ? new Set(pick.map(Number)) : null;
  return orderLines.map((l, i) => {
    const m = matched[i];
    if (!m?.so || (chosen && !chosen.has(i))) return l;
    const cost = num(l.cost);
    const gap = cost != null && m.so.rate != null ? m.so.rate - cost : null;
    return { ...l, actual_rate: m.so.rate, actual_qty: m.so.qty, actual_po: m.so.po_number, actual_order_id: m.so.order_id,
      actual_margin: gap != null ? Math.round(gap * 10000) / 10000 : null, actual_margin_total: gap != null && m.so.qty ? r2(gap * m.so.qty) : null };
  });
}

// The lines marked "take from the sales order" whose sales order has now come in and that have no actual rate yet:
// their indexes, for withActuals' `pick` (taken by themselves when the order is looked at — owner, 21 Nov 2026).
export const autoPick = (orderLines = [], matched = []) => orderLines
  .map((l, i) => (l.rate_from_so && l.actual_rate == null && matched[i]?.so ? i : null)).filter(i => i != null);

// ── Undo an order finalised (owner, 9 Dec 2026: "after order is finalised, give rights to undo it") ──────────────────────────
// Where an item goes back to: the stage it was finalised from (kept on its 'order' event since 9 Dec 2026), else what the
// row itself says — a counter-offer → Counter, a quotation sent → Sent, a quotation made → Quotations, final prices → Final
// price, else Costing (costed). `was` = the event's stage, when kept; `quotationStatus` = its quotation's, when it has one.
export const UNDO_TO = Object.freeze(['costing', 'price_pending', 'quote_ready', 'sent', 'countered']);
export function undoStatus(e = {}, was = null, quotationStatus = null) {
  if (UNDO_TO.includes(was)) return was;
  const live = e.quotation_id && quotationStatus && !['cancelled', 'superseded'].includes(quotationStatus);
  if (Array.isArray(e.counter) && e.counter.length) return 'countered';
  if (live && quotationStatus === 'sent') return 'sent';
  if (live) return 'quote_ready';
  if (Array.isArray(e.final_prices) && e.final_prices.length) return 'price_pending';
  return 'costing';
}
