// The enquiry desk's screen helpers (server rules: server/src/enquiry-desk.js).
import { num } from './costing.js';
import { blankValue } from './costingUi.js';
import { finishFromEnquiry } from './costingRules.js';

// The desk's tabs (owner, 21 Nov 2026: "consolidation required … only pending, sent and all; it should have a status
// band"). Enquiries land, are costed and priced, and counters come back, all in ONE list — Pending — so a row no longer
// hops tabs. Sent holds what is with the customer; All holds everything, finalised orders too. Dropped and Settings sit to
// the side. Every row carries a status band: Pending · Sent · Mailed · Counter · Finalised.
export const DESK_STAGES = ['new', 'ready', 'costing', 'costed', 'price_pending', 'quote_ready', 'countered', 'sent', 'ordered', 'lost'];
// The finer stages, grouped by the work they wait on — the selection dock offers each group's buttons.
export const COST_STAGES = ['new', 'ready', 'costing'];
export const PRICE_STAGES = ['costed', 'price_pending'];

// The band: where a row stands with the customer.
//   Pending    still with us — new, being costed, waiting for its price or approval, or finalised with no draft yet
//   Sent       the quotation is made and its reply sits in Gmail as a draft, waiting to be sent
//   Mailed     the quotation went to the customer
//   Counter    the customer came back with their own prices
//   Finalised  the customer agreed — the order is kept (the row turns green)
//   Lost       the customer did not order (the row turns red) — the other way a decision ends
export const BANDS = [
  { key: 'pending', label: 'Pending', on: 'bg-orange-500 text-white' },
  { key: 'sent', label: 'Sent', on: 'bg-indigo-500 text-white' },
  { key: 'mailed', label: 'Mailed', on: 'bg-sky-600 text-white' },
  { key: 'counter', label: 'Counter', on: 'bg-amber-500 text-white' },
  { key: 'finalised', label: 'Finalised', on: 'bg-emerald-600 text-white' },
  { key: 'lost', label: 'Lost', on: 'bg-red-600 text-white' },
];
// The five steps the band's bars show; Lost ends on the last step, like Finalised.
export const BAND_STEPS = BANDS.filter(b => b.key !== 'lost');
const BAND_LABEL = Object.fromEntries(BANDS.map(b => [b.key, b.label]));
const liveQuote = e => !!e?.quotation_id && !['cancelled', 'superseded'].includes(e.quotation_status);
export function bandOf(e) {
  const st = e?.stage;
  if (st === 'ordered') return 'finalised';
  if (st === 'lost') return 'lost';
  if (st === 'countered') return 'counter';
  if (st === 'sent') return 'mailed';
  if (st === 'quote_ready' && liveQuote(e) && ['drafted', 'sent'].includes(e.quotation_status)) return 'sent';
  if (st === 'dropped') return null;
  return 'pending';
}

// Tabs (owner, 21 Nov 2026: "Pending, then pending for finalisation, then these are sent … finalised, order lost … all
// should be in the last"). Each takes the rows its `match` says:
//   Pending                    still to be costed
//   Pending for finalisation   costed and not decided yet: waiting for our final price, approval or the quotation, a
//                              counter waiting for our revised price — AND a quotation already sent to the party (owner,
//                              21 Nov 2026: "sent but not yet finalised … should be kept in pending for finalisation"),
//                              until it is Finalised, Order lost or dropped
//   Sent                       what has been mailed to the party (or sits in Gmail as a draft), not decided yet
//   Finalised                  the order is won     ·   Order lost  the customer did not order   ·   All  everything
export const DESK_TABS = [
  // the desk's front page (owner, 21 Nov 2026: "before pending, we should have a dashboard … with their number. Then we
  // should be able to reach that chip") — it lists no rows of its own
  { key: 'dashboard', label: 'Dashboard', match: () => false, dashboard: true },
  { key: 'pending', label: 'Pending', match: e => COST_STAGES.includes(e.stage) },
  { key: 'finalise', label: 'Pending for finalisation', match: e => ['counter', 'sent', 'mailed'].includes(bandOf(e)) || (bandOf(e) === 'pending' && !COST_STAGES.includes(e.stage)) },
  { key: 'sent', label: 'Sent', match: e => ['sent', 'mailed'].includes(bandOf(e)) },
  { key: 'won', label: 'Finalised', match: e => e.stage === 'ordered' },
  { key: 'lost', label: 'Order lost', match: e => e.stage === 'lost' },
  { key: 'all', label: 'All', match: e => !!bandOf(e) },
  // off to the side, with Settings
  { key: 'dropped', label: 'Dropped', match: e => e.stage === 'dropped', side: true },
];
// The decision on a quoted row (21 Nov 2026): won (green), lost (red), or still open.
export const decisionOf = e => (e?.stage === 'ordered' ? 'won' : e?.stage === 'lost' ? 'lost' : 'open');
export const DECISION_ROW = { won: 'bg-emerald-50/80', lost: 'bg-red-50/80' };
// A row the customer can still decide on: its quotation went out (Sent, Mailed or Counter).
export const awaitsDecision = e => ['sent', 'mailed', 'counter'].includes(bandOf(e));

// What a won row booked, from its order line: the rate agreed against our cost — ₹ a carton, ₹ on the order, and % over
// our cost (the same measure as the counter's "vs actual cost"). Null when the row has no order line.
export function bookedPL(e) {
  const l = e?.order_line;
  if (!l) return null;
  const rate = l.rate != null ? Number(l.rate) : null;
  const cost = l.cost != null ? Number(l.cost) : null;
  const qty = Number(l.qty) || 0;
  const unit = rate != null && cost != null ? rate - cost : null;
  // The sales order's actual rate and quantity, once taken in (21 Nov 2026) — the order stays finalised at `rate`.
  const aRate = l.actual_rate != null ? Number(l.actual_rate) : null;
  const aQty = l.actual_qty != null ? Number(l.actual_qty) : qty;
  const aUnit = aRate != null && cost != null ? aRate - cost : null;
  const actual = aRate != null ? { po: l.actual_po || null, rate: aRate, qty: aQty, unit: aUnit, total: aUnit != null ? aUnit * aQty : null,
    value: aRate * aQty, pct: aUnit != null && cost ? (aUnit / cost) * 100 : null } : null;
  return { qty, rate, cost, unit, total: unit != null ? unit * qty : null, value: rate != null ? rate * qty : null,
    pct: unit != null && cost ? (unit / cost) * 100 : null, actual };
}
// A row's quoted value: its first quantity at its final (else our quoted) price.
const quotedValue = e => {
  const p = (e?.prices || [])[0];
  const price = p ? Number(p.final ?? p.ours ?? NaN) : NaN;
  return p && Number.isFinite(price) ? price * Number(p.qty || 0) : 0;
};
// The decisions, added up: won and lost by count and value, the win rate, and what the won orders booked over our cost.
export function decisionSummary(rows = []) {
  const quoted = rows.filter(e => ['sent', 'mailed', 'counter', 'finalised', 'lost'].includes(bandOf(e)));
  const won = quoted.filter(e => decisionOf(e) === 'won');
  const lost = quoted.filter(e => decisionOf(e) === 'lost');
  // what the sales order says, once taken in; else what was finalised
  const pls = won.map(bookedPL).filter(Boolean).map(x => (x.actual ? { ...x, ...x.actual, cost: x.cost } : x));
  const wonValue = pls.reduce((s, x) => s + (x.value || 0), 0);
  const wonCost = pls.filter(x => x.cost != null).reduce((s, x) => s + x.cost * x.qty, 0);
  const booked = pls.reduce((s, x) => s + (x.total || 0), 0);
  return {
    quoted: quoted.length, open: quoted.length - won.length - lost.length, won: won.length, lost: lost.length,
    win_rate: won.length + lost.length ? (won.length / (won.length + lost.length)) * 100 : null,
    won_value: wonValue, lost_value: lost.reduce((s, e) => s + quotedValue(e), 0),
    booked, booked_pct: wonCost ? (booked / wonCost) * 100 : null, at_loss: pls.filter(x => (x.total || 0) < 0).length,
  };
}

// Batches (owner, 21 Nov 2026: "the whole batch on page 1, and then the list view of the products … batch-wise
// calculation … which customer, what products it is having pending"): one batch per mail — a customer's whole enquiry —
// and, for enquiries typed in by hand, one per customer and day. Each batch counts its rows by where they stand and adds up
// its money at each row's first quantity: our price, our cost, the profit between, and what they ask where they countered.
const firstPrice = e => (e.prices || [])[0] || null;
export function batchesOf(rows = []) {
  const by = new Map();
  for (const e of rows) {
    const day = String(e.created_at || '').slice(0, 10);
    const key = e.mail_id ? `m${e.mail_id}` : `t${(e.customer_name || e.contact_email || '').toLowerCase()}|${day}`;
    let b = by.get(key);
    if (!b) {
      b = { key, mail_id: e.mail_id || null, customer: e.customer_name || e.contact_email || 'Customer', subject: e.mail_subject || (e.mail_id ? '' : 'typed in'),
        received: e.mail_received_at || e.created_at, of: e.mail_items || null, rows: [],
        counts: { to_cost: 0, to_price: 0, counter: 0, quoted: 0, mailed: 0, won: 0, lost: 0 },
        value: 0, cost: 0, priced: 0, theirs: 0, theirs_base: 0 };
      by.set(key, b);
    }
    b.rows.push(e);
    const band = bandOf(e);
    if (COST_STAGES.includes(e.stage)) b.counts.to_cost++;
    else if (PRICE_STAGES.includes(e.stage)) b.counts.to_price++;
    else if (band === 'counter') b.counts.counter++;
    else if (band === 'finalised') b.counts.won++;
    else if (band === 'lost') b.counts.lost++;
    else if (band === 'mailed') b.counts.mailed++;
    else if (e.stage === 'quote_ready') b.counts.quoted++;
    const p = firstPrice(e);
    const price = p ? Number(p.final ?? p.ours ?? p.proposed) : NaN;
    const cost = p ? Number(p.cost) : NaN;
    const qty = p ? Number(p.qty) || 0 : 0;
    if (Number.isFinite(price) && price > 0 && Number.isFinite(cost) && cost > 0) {
      b.value += price * qty; b.cost += cost * qty; b.priced++;
      if (p.theirs != null && Number(p.theirs) > 0) { b.theirs += Number(p.theirs) * qty; b.theirs_base += price * qty; }
    }
  }
  return [...by.values()].map(b => ({
    ...b,
    profit: b.priced ? b.value - b.cost : null,
    pct: b.cost ? ((b.value - b.cost) / b.cost) * 100 : null,
    // what their counter asks off our price, over the rows they countered
    asked_pct: b.theirs_base ? ((b.theirs - b.theirs_base) / b.theirs_base) * 100 : null,
    pending: b.counts.to_cost + b.counts.to_price + b.counts.counter,
  })).sort((x, y) => String(y.received).localeCompare(String(x.received)));
}
// The customers on the desk, most rows first: [{ name, n }].
export const customersOf = (rows = []) => [...rows.reduce((m, e) => {
  const k = e.customer_name || e.contact_email || 'Customer';
  return m.set(k, (m.get(k) || 0) + 1);
}, new Map())].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));

// The dashboard (21 Nov 2026): per tab, how many rows and their money at each row's first quantity — our price, our cost and
// the profit between (a won row at its sales order's actual rate once taken in) — and what needs a person now, each with the
// tab it opens.
const moneyOf = e => {
  const pl = bookedPL(e);
  if (pl) {
    const x = pl.actual || pl;
    return x.value != null && pl.cost != null ? { value: x.value, cost: pl.cost * (x.qty ?? pl.qty) } : null;
  }
  const p = (e.prices || [])[0];
  const price = p ? Number(p.final ?? p.ours ?? p.proposed) : NaN;
  const cost = p ? Number(p.cost) : NaN;
  return price > 0 && cost > 0 ? { value: price * Number(p.qty || 0), cost: cost * Number(p.qty || 0) } : null;
};
export function dashboardOf(rows = []) {
  const tiles = DESK_TABS.filter(t => !t.side && !t.dashboard).map(t => {
    const rs = rows.filter(t.match);
    let value = 0, cost = 0, priced = 0;
    for (const e of rs) { const m = moneyOf(e); if (m) { value += m.value; cost += m.cost; priced++; } }
    return { key: t.key, label: t.label, n: rs.length, priced, value, cost, profit: priced ? value - cost : null,
      pct: cost ? ((value - cost) / cost) * 100 : null, customers: new Set(rs.map(e => e.customer_name || e.contact_email)).size,
      // Who is behind the number (owner, 9 Dec 2026: "only the number is there, and we have to open it up"): the customers,
      // most rows first, and the first products — so a tile says whose enquiries they are without being opened.
      who: customersOf(rs).slice(0, 3),
      products: rs.slice(0, 3).map(e => e.product_name).filter(Boolean) };
  });
  const lossOnSO = rows.filter(e => (bookedPL(e)?.actual?.total ?? 0) < 0);
  const attention = [
    { key: 'new', tab: 'pending', n: rows.filter(e => e.status === 'new').length, text: 'new enquiries nobody has started on' },
    { key: 'held', tab: 'pending', n: rows.filter(e => COST_STAGES.includes(e.stage) && e.auto_cost_why).length, text: 'could not be costed by themselves — need a person' },
    { key: 'approve', tab: 'finalise', n: rows.filter(e => PRICE_STAGES.includes(e.stage) && e.costing_status !== 'approved').length, text: 'costings waiting for approval' },
    { key: 'counter', tab: 'finalise', n: rows.filter(e => e.stage === 'countered').length, text: 'counter-offers waiting for our revised price' },
    { key: 'nomail', tab: 'finalise', n: rows.filter(e => e.stage === 'quote_ready' && bandOf(e) === 'pending').length, text: 'quotations made, no mail yet' },
    { key: 'below', tab: 'finalise', n: rows.filter(e => PRICE_STAGES.includes(e.stage) && (e.prices || []).some(p => Number(p.final) > 0 && Number(p.cost) > 0 && Number(p.final) < Number(p.cost))).length, text: 'priced below our cost' },
    { key: 'draft', tab: 'sent', n: rows.filter(e => bandOf(e) === 'sent').length, text: 'drafts in Gmail, not sent yet' },
    { key: 'soloss', tab: 'won', n: lossOnSO.length, text: 'won orders losing money at the sales order\'s rate' },
  ].filter(a => a.n > 0);
  return { tiles, attention, decisions: decisionSummary(rows.filter(e => !!bandOf(e))) };
}

export const rowsOfTab = (tab, rows) => {
  const t = DESK_TABS.find(x => x.key === tab);
  if (!t || !rows) return rows || [];
  return rows.filter(t.match);
};
// "CI-ENQ-0003 → Pending": where a stage sits on the desk, for the undo bar and the costing's header.
export const whereText = stage => (stage === 'dropped' ? 'Dropped' : BAND_LABEL[bandOf({ stage })] || stage);
export const STAGE_BACKWARD = { ready: 'new', costing: 'new', costed: 'ready', price_pending: 'ready', quote_ready: 'price_pending' };

export const STAGE_TONE = {
  new: 'bg-sky-100 text-sky-800',
  ready: 'bg-indigo-100 text-indigo-800',
  costing: 'bg-amber-100 text-amber-800',
  costed: 'bg-teal-100 text-teal-800',
  price_pending: 'bg-orange-100 text-orange-800',
  quote_ready: 'bg-emerald-100 text-emerald-800',
  sent: 'bg-slate-200 text-slate-700',
  dropped: 'bg-slate-100 text-slate-500',
  countered: 'bg-amber-200 text-amber-900',
  ordered: 'bg-emerald-200 text-emerald-900',
  lost: 'bg-red-100 text-red-800',
};

export const QUOTE_TONE = {
  ready: 'bg-emerald-100 text-emerald-800', queued: 'bg-sky-100 text-sky-800', drafted: 'bg-indigo-100 text-indigo-800',
  sent: 'bg-slate-200 text-slate-700', cancelled: 'bg-slate-100 text-slate-500', superseded: 'bg-slate-100 text-slate-500 line-through',
};
export const QUOTE_LABEL = { ready: 'Ready for a draft', queued: 'With Claude', drafted: 'Draft in Gmail — send it from Gmail', sent: 'Sent', cancelled: 'Cancelled', superseded: 'Replaced by a revised quotation' };

export const JOB_LABEL = { fetch: 'Fetch from mail', draft: 'Draft in Gmail' };

// A mailbox as the desk shows it (owner, 12–13 Nov 2026: "Get rid of this also: this trial thing" → "Address customers
// too"): by its address. "Trial" only describes a mailbox whose replies go back to itself (send_to 'own'), never the
// mailbox's name — the desk's mailbox in use answers customers and is not a trial.
export function mailboxTag(box) {
  if (!box) return { text: 'No mailbox in use', tone: 'bg-red-100 text-red-800', title: '' };
  const own = box.send_to !== 'customers';
  return {
    text: own ? `TRIAL · ${box.email} · replies go only to itself` : box.email,
    tone: own ? 'bg-amber-100 text-amber-900' : 'bg-emerald-100 text-emerald-900',
    title: own ? 'Replies from this mailbox go only to its own address' : 'Replies go to the customer',
  };
}

// Who reads a waiting Fetch, and when (14 Nov 2026, "Cloud trigger instead"). The company mailbox: its own cloud routine
// at once when linked, else the office computer's AVS at its hours — the office computer is Windows, with no watcher, so
// nothing there starts "within a minute". The trial mailbox: the owner's Mac, within a minute. `cloud` = the desk's
// { trial, business } links.
export const OFFICE_RUNS = '7:30 am, 1 pm, 3:30 pm or 5:30 pm';
const officeRun = `the office computer's next AVS run reads it (${OFFICE_RUNS})`;
export function fetchWaitText(job, cloud = {}) {
  if (job.fire_status === 'office') return `Waiting for the office computer's next AVS run (${OFFICE_RUNS}).`;
  if (job.fire_status === 'cloud') return `Claude was started in the cloud ${dateText(job.fired_at)} — the enquiries land here in a few minutes.`;
  if (job.fire_status === 'cloud_failed') {
    const linked = !!(cloud?.[job.mailbox]?.linked || cloud?.both?.linked);
    return `Claude in the cloud did not start: ${job.fire_error || 'no answer'}. Press Fetch again${linked ? '' : ', or link Claude in Settings'}`
      + (job.mailbox === 'business' ? ` — otherwise ${officeRun}.` : '.');
  }
  return 'Waiting for the Mac — its Claude starts within a minute when the Mac is on.';
}
// What one press of Fetch from mail did, for both mailboxes (16 Dec 2026): { tone, text } for the toast. `r` is the
// fetch answer: { jobs: [{ id, mailbox, mailbox_email, already, cloud }], cloud, linked }.
export function fetchAllText(r) {
  const jobs = r?.jobs || [];
  const ids = jobs.map(j => j.id).join(' and ');
  const n = jobs.length === 1 ? 'Job' : 'Jobs';
  if (r?.linked) {
    if (!r.cloud) return { tone: 'success', text: `${n} ${ids}: already with Claude — the enquiries land here as they are filed.` };
    if (r.cloud.ok) return { tone: 'success', text: `Fetch started (${n.toLowerCase()} ${ids}) — Claude is reading both mailboxes in the cloud; the enquiries land here in a few minutes.` };
    return { tone: 'error', text: `${n} ${ids} queued, but Claude in the cloud did not start: ${r.cloud.error || 'no answer'}. Press Fetch from mail again.` };
  }
  // The routine for both mailboxes is not linked yet: each mailbox went as before.
  const lines = jobs.map(j => {
    const who = j.mailbox_email || (j.mailbox === 'business' ? 'the company mailbox' : 'the trial mailbox');
    if (j.cloud?.ok) return `${who}: Claude started in the cloud`;
    if (j.cloud && j.cloud.status !== 'not_linked') return `${who}: the cloud did not start (${j.cloud.error || 'no answer'})`;
    if (j.already) return `${who}: already queued`;
    return `${who}: ${j.mailbox === 'business' ? "the office computer's next AVS run" : 'the Mac, within a minute'}`;
  });
  return { tone: 'success', text: `Fetch queued (${n.toLowerCase()} ${ids}) — ${lines.join('; ')}.` };
}
export const fetchQueuedText = (mailbox, id) => (mailbox === 'business'
  ? `Fetch queued (job ${id}) — ${officeRun}`
  : `Fetch queued (job ${id}) — the Mac starts within a minute when it is on; the enquiries land here as they are filed`);

// A row whose mail came to a mailbox other than the one in use (13 Nov 2026: the office AVS files the business
// mailbox) names that mailbox, so a person knows where its reply goes from. A row typed in by hand has none.
export function mailboxNote(e, desk) {
  if (!e?.mailbox || !desk || e.mailbox === desk.in_use?.key) return null;
  const box = (desk.mailboxes || []).find(b => b.key === e.mailbox);
  return box?.email ? `to ${box.email}` : null;
}

export const rupees = (n, dp = 2) => (n == null || Number.isNaN(Number(n)) ? '—'
  : `₹${Number(n).toLocaleString('en-IN', { minimumFractionDigits: dp, maximumFractionDigits: dp })}`);
export const qtyText = n => (n == null ? '—' : Number(n).toLocaleString('en-IN'));
export const quantitiesText = qs => (qs?.length ? qs.map(qtyText).join(' · ') : '—');
export const dateText = d => (d ? new Date(d).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');

// "10,000, 25k" typed in a box → numbers (the server reads "1 lakh" and the rest the same way).
export function parseQuantities(textValue) {
  return String(textValue || '').split(/[,;/\n]|\s+and\s+/i).map(s => {
    const m = s.toLowerCase().replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*(lakhs?|lacs?|k)?/);
    if (!m) return null;
    const n = Math.round(Number(m[1]) * (!m[2] ? 1 : m[2].startsWith('l') ? 100000 : 1000));
    return n > 0 ? n : null;
  }).filter(Boolean);
}

// New costing, started from an enquiry: what the customer asked is kept as typed; the costing's
// auto-fill (Product Master, Size Library, history, Rates) fills the rest.
export function costingValueFromEnquiry(e, defaults = {}) {
  const v = blankValue(defaults);
  const from = { kind: 'manual', note: `from ${e.enquiry_no}` };
  v.customer_id = e.customer_id ?? null;
  v.customer_name = e.customer_name || '';
  v.product_id = e.product_id ?? null;
  v.product_name = e.product_name || '';
  v.size_text = e.size_key || e.size_text || '';
  v.style = e.style || null;
  v.opening = e.opening ?? null;
  const qs = e.quantities || [];
  for (const [k, x] of [['qty', qs[0]], ['gsm', e.gsm], ['colours', e.colours]]) {
    if (num(x) > 0) { v.inputs[k] = num(x); v.sources[k] = from; }
  }
  if (num(e.target_price) > 0) { v.inputs.target_price = num(e.target_price); v.sources.target_price = from; }
  for (const k of ['size_text', 'style', 'customer_name']) if (v[k]) v.sources[k] = from;
  if (qs.length > 1) v.quantities = qs.slice(1);
  v.remarks = [`From enquiry ${e.enquiry_no}`, e.board && `board ${e.board}`, e.coating && `coating ${e.coating}`, e.specs].filter(Boolean).join(' — ');
  // The finish the customer asked for (coating, embossing, leafing) — the house rules turn it into rates.
  v.finish = finishFromEnquiry(e);
  v.enquiry_id = e.id;
  v.enquiry_no = e.enquiry_no;
  return v;
}

// A desk row whose costing is CI Plant's own draft it could not finish (an incomplete auto-costing: held for "needs
// pasting" and the like) holds the Rates defaults no rule could replace. The desk opens it in the form as a FRESH fill from
// the enquiry, never as that saved draft; saving links the new costing and hides the draft (server: linkEnquiry). Final
// review C1. Any other costing opens as it was saved.
export const startsFresh = e => !!(e?.costing_live && e.costing_id && e.costing_auto && !e.costing_complete);

// A saved costing opened for an enquiry. `fresh` (copied from an earlier costing to cost this enquiry): the
// enquiry's customer, product and first quantity, the copy's size, layout and rates. Either way the other
// quantities asked show under "Price at other quantities" — the prices Final price will propose.
export function withEnquiry(v, e, { fresh = false, copiedFrom = null } = {}) {
  const out = { ...v, enquiry_id: e.id, enquiry_no: e.enquiry_no, sources: { ...(v.sources || {}) } };
  const qs = (e.quantities || []).map(Number).filter(q => q > 0);
  if (fresh) {
    const from = { kind: 'manual', note: `from ${e.enquiry_no}` };
    out.customer_id = e.customer_id ?? null;
    out.customer_name = e.customer_name || '';
    out.product_id = e.product_id ?? null;
    out.product = null;
    out.product_name = e.product_name || v.product_name || '';
    if (qs[0]) { out.inputs = { ...out.inputs, qty: qs[0] }; out.sources.qty = from; }
    out.remarks = [`From enquiry ${e.enquiry_no}`, copiedFrom && `started from ${copiedFrom}`].filter(Boolean).join(' — ');
    out.finish = finishFromEnquiry(e);
  }
  const own = num(out.inputs?.qty);
  const others = qs.filter(q => q !== own);
  if (others.length) out.quantities = [...new Set([...(out.quantities || []), ...others])].sort((a, b) => a - b);
  return out;
}

// What a bulk costing row starts from, for each enquiry costed together.
export const bulkSeedFromEnquiry = e => ({
  product_name: e.product_name || '', size_text: e.size_key || e.size_text || '', qty: (e.quantities || [])[0] ?? null,
  style: e.style || null, gsm: e.gsm ?? null, colours: e.colours ?? null, enquiry_id: e.id, enquiry_no: e.enquiry_no,
  finish: finishFromEnquiry(e),
});
// The quantities a bulk costing of these enquiries also prices at: every one asked beyond each row's own (up to six).
export const extraQuantities = es => [...new Set(es.flatMap(e => (e.quantities || []).slice(1).map(Number)).filter(q => q > 0))]
  .sort((a, b) => a - b).slice(0, 6);

// Bulk price changes on ticked rows: from each row's final (or suggested) price.
export function adjustPrice(base, { mode, amount }) {
  const b = num(base);
  if (!(b > 0)) return null;
  if (mode === 'add') return Math.round((b + (num(amount) || 0)) * 100) / 100;
  if (mode === 'pct') return Math.ceil(b * (1 + (num(amount) || 0) / 100) * 100 - 1e-6) / 100;
  if (mode === 'round') return Math.ceil(b / 0.05 - 1e-6) * 0.05 > 0 ? Math.round(Math.ceil(b / 0.05 - 1e-6) * 5) / 100 : null;
  return b;
}

// ── Auto costing on the desk (owner, 20 Nov 2026) ───────────────────────────────────────────────
// What a priced row (costed, final price pending) says of its costing: a draft waits for a manager's Approve (auto, or revised by a person — the
// revision makes it theirs but it still needs approval); an approved one says by whom.
export function autoPill(e) {
  if (!e || e.stage === undefined || !['costed', 'price_pending'].includes(e.stage)) return null;
  if (e.costing_status === 'approved') return { text: `Approved by ${e.costing_approved_by || 'Management'}`, tone: 'green' };
  if (e.costing_status === 'draft') return { text: e.costing_auto ? 'Auto · waiting for approval' : 'Waiting for approval', tone: 'amber' };
  return null;
}
export const PILL_TONE = { amber: 'bg-amber-100 text-amber-900 ring-amber-200', green: 'bg-emerald-100 text-emerald-900 ring-emerald-200' };

// What a mail's one reply waits on, as mailReplyState (server/src/enquiry-desk.js) reports it, in that order.
export function replyLine(e) {
  const r = e?.reply;
  if (!r) return null;
  if (r.quoted?.length) return `Part of this mail went on ${r.quoted.join(', ')} — send these from here`;
  // Approve is offered on priced rows only; Send quotation on a finalised row finishes a cut-off reply (final review I1).
  if (r.resume) return 'Finalised, reply not finished — press Send quotation';
  if (r.waiting?.length) {
    const [w, ...rest] = r.waiting;
    return `Reply waits on ${w.enquiry_no}: ${w.why}${rest.length ? ` and ${rest.length} more` : ''}`;
  }
  if (r.ready) return "Ready to reply — a manager's Approve makes it";
  return null;
}

// Why a row still to be costed was not costed by itself. `auto_cost_stopped` comes from the server (one stale-claim threshold).
export function heldLine(e) {
  if (!e || !['new', 'ready', 'costing'].includes(e.stage) || !e.auto_cost_why) return null;
  if (e.auto_cost_why === 'being costed') return e.auto_cost_stopped ? 'Costing stopped part-way — press Cost it for me' : 'Being costed by CI Plant now';
  return /^could not/i.test(e.auto_cost_why) ? e.auto_cost_why : `Could not cost it by itself: ${e.auto_cost_why}`;
}

const mails = n => `${n} more mail${n === 1 ? '' : 's'}`;
// The reply step's answer in words, one line each — Approve's, and a Management drop's or delete's (a mail left with
// nothing waiting gets its reply then): each reply, the mails not reached in the press's time, what still waits.
export function replyLines(r) {
  const lines = [];
  for (const rep of r?.replies || []) {
    const failed = new Map((rep.failed || []).map(f => [f.id, f.why]));
    const drafted = new Set((rep.drafted || []).map(d => d.id));
    for (const q of rep.quotations || []) {
      // no draft and no failure = the person chose "quotation only" (21 Nov 2026) — not an error
      lines.push(`Quotation ${q.quotation_no} made · ${drafted.has(q.id) ? 'draft saved' : failed.has(q.id) ? `draft not made: ${failed.get(q.id)}` : 'no mail draft — Send quotation or Mark as sent when it goes'}`);
    }
    // a failure with no quotation of its own (the reply itself stopped)
    for (const [id, why] of failed) if (!(rep.quotations || []).some(q => q.id === id)) lines.push(`Reply not made: ${why}`);
  }
  if ((r?.later || []).length) lines.push(`${mails(r.later.length)}: reply not made yet — press Approve again`);
  for (const w of r?.waiting || []) {
    if (w.waiting?.length) lines.push(`M${w.mail_id} still waits on ${w.waiting.map(x => `${x.enquiry_no}: ${x.why}`).join('; ')}`);
    if (w.quoted?.length) lines.push(`M${w.mail_id}: part of it went on ${w.quoted.join(', ')} — send the rest from here`);
  }
  return lines;
}
const replyFailed = r => (r?.replies || []).some(x => (x.failed || []).length);

// The Approve answer in words, one line each: what was approved, each reply, what still waits, what was not approved.
export function approveSummary(r) {
  const lines = [`Approved ${(r.approved || []).length}`, ...replyLines(r)];
  if ((r.skipped || []).length) lines.push(`Not approved: ${r.skipped.map(s => `${s.enquiry_no} ${s.why}`).join('; ')}`);
  return lines;
}

// A move's answer in words (final review I5): what moved (`said`), then what the reply step did — a Management drop or
// delete may have made a mail's reply. `moveTone`: Approve's tone when there is a reply line, else null (the bar alone, as
// for any move).
export const moveSummary = (r, said = null) => [said, ...replyLines(r)].filter(Boolean);
export const moveTone = r => (!replyLines(r).length ? null : replyFailed(r) ? 'error' : 'info');

// "Cost it for me": what was costed, and the rows a person must do (held, or failed); then the rows it left as they are,
// with why, and how many it did not reach in the call's time (M1).
export function autoCostSummary(r) {
  const costed = Array.isArray(r.costed) ? r.costed.length : Number(r.costed) || 0;
  return `Costed ${costed} · ${(r.held || []).length + (r.failed || []).length} need a person`;
}
export function autoCostLines(r) {
  const lines = [autoCostSummary(r)];
  if (r.held?.length) lines.push(`Needs a person: ${r.held.map(h => `${h.enquiry_no} ${h.why}`).join('; ')}`);
  if (r.failed?.length) lines.push(`Not costed, it failed: ${r.failed.map(f => `${f.enquiry_no} ${f.why}`).join('; ')}`);
  if (r.skipped?.length) lines.push(`Not costed: ${r.skipped.map(s => `${s.enquiry_no} ${s.why}`).join('; ')}`);
  if (Number(r.left) > 0) lines.push(`${Number(r.left)} not reached — press Cost it for me again`);
  return lines;
}
// The toast's tone: error when anything failed, info when there is more to read, else success.
export const autoCostTone = r => (r.failed?.length ? 'error' : r.held?.length || r.skipped?.length || Number(r.left) > 0 ? 'info' : 'success');
export const approveTone = r => (replyFailed(r) ? 'error' : approveSummary(r).length > 1 ? 'info' : 'success');

// A fetch's progress bar (owner, 16 Dec 2026: "after I fetch from email, just give me a progress bar", like AVS and the
// COA register). From the job's status and its running tally (`live`, kept as Claude files): { pct, tone, text }.
// tone: run | ok | bad. Mails already on the desk are never filed again; the bar says how many were skipped as such.
const countOf = (k, one, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
export function fetchProgress(job) {
  const live = job?.live || {};
  const r = job?.result || {};
  const already = Number(live.already ?? r.skipped) || 0;
  const made = Number(live.enquiries) || 0;
  const mails = Number(live.mails ?? r.filed) || 0;
  const again = Number(live.asked_again) || 0;
  const counters = Number(live.counters ?? r.counters) || 0;
  const tally = [
    made ? `${countOf(made, 'new enquiry', 'new enquiries')}` : mails ? `${countOf(mails, 'mail')} filed` : null,
    again ? `${again} asked again (marked on their row)` : null,
    counters ? `${countOf(counters, 'counter-offer')}` : null,
    already ? `${already} already on the desk — not filed again` : null,
  ].filter(Boolean).join(' · ');
  if (!job) return { pct: 0, tone: 'run', text: '' };
  if (job.status === 'done') return { pct: 100, tone: 'ok', text: `Done — ${tally || 'no new enquiries'}` };
  if (job.status === 'failed') return { pct: 100, tone: 'bad', text: `Failed: ${job.error || 'Claude reported a failure'}` };
  if (job.status === 'cancelled') return { pct: 100, tone: 'bad', text: 'Cancelled' };
  if (job.status === 'working') {
    const calls = Number(live.calls) || 0;
    return { pct: Math.min(90, 30 + calls * 15), tone: 'run', text: `Reading the mail and filing…${tally ? ` So far: ${tally}` : ''}` };
  }
  if (job.fire_status === 'cloud') return { pct: 12, tone: 'run', text: 'Claude is starting in the cloud…' };
  if (job.fire_status === 'cloud_failed') return { pct: 5, tone: 'bad', text: `Claude did not start${job.fire_error ? `: ${job.fire_error}` : ''}` };
  return { pct: 5, tone: 'run', text: 'Waiting for Claude to start…' };
}

// The fetches of the latest press of Fetch from mail: the newest fetch job and those queued with it (one per mailbox).
export function latestPress(jobs) {
  const fetches = (jobs || []).filter(j => j.kind === 'fetch');
  if (!fetches.length) return [];
  const t0 = new Date(fetches[0].queued_at).getTime();
  const seen = new Set();
  return fetches.filter(j => Math.abs(new Date(j.queued_at).getTime() - t0) < 120000 && !seen.has(j.mailbox) && seen.add(j.mailbox))
    .sort((a, b) => (a.mailbox === 'business' ? -1 : 1) - (b.mailbox === 'business' ? -1 : 1));
}
