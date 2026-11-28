// FromOrders: F4 on a sales invoice — the party's open order lines still to bill (design docs/superpowers/specs/2026-11-21-ga-own-invoicing-
// design.md §8.6, §8.16; plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 19). Props:
//
//   <FromOrders book={book} party={ledgerId} ticked={[lineId]} onAdd={lines => …} onClose={() => …} />
//
// GET /general-accounting/sales-orders/pending-lines?book&party, the soonest due first. ↑/↓ move, Space ticks a line, its quantity can be
// changed (what is pending, first), and Enter adds the ticked lines to the invoice, each with its order line, item, line text, rate, HSN,
// unit and UQC. `ticked` opens with those lines ticked (the Pending Orders report's Bill).
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../../api.js';
import { Button, Input } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import { gaDateText } from '../../../lib/general-accounting/voucher.js';

const qtyText = e3 => String(Math.round(e3) / 1000);

export default function FromOrders({ book, party, ticked = [], onAdd, onClose }) {
  const [lines, setLines] = useState(null);
  const [picked, setPicked] = useState(() => new Map());     // line id → the quantity typed
  const [at, setAt] = useState(0);
  const list = useRef(null);
  useEffect(() => {
    let live = true;
    api.get(`/general-accounting/sales-orders/pending-lines?${new URLSearchParams({ book: String(book.id), party: String(party) })}`)
      .then(a => {
        if (!live) return;
        setLines(a.lines ?? []);
        setPicked(new Map((a.lines ?? []).filter(l => ticked.includes(l.line_id)).map(l => [l.line_id, qtyText(l.pending_e3)])));
      })
      .catch(() => { if (live) setLines([]); });
    return () => { live = false; };
  }, [book.id, party]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { list.current?.focus(); }, [lines]);
  const rows = lines ?? [];
  const toggle = l => setPicked(m => {
    const next = new Map(m);
    if (next.has(l.line_id)) next.delete(l.line_id); else next.set(l.line_id, qtyText(l.pending_e3));
    return next;
  });
  const chosen = useMemo(() => rows.filter(l => picked.has(l.line_id)), [rows, picked]);
  const add = () => {
    if (!chosen.length) return;
    onAdd(chosen.map(l => ({
      item: l.item_source ? { source: l.item_source, id: l.item_id, code: l.item_code ?? null, name: l.item_name, party_code: l.party_item_code ?? null } : null,
      description: l.description ?? '', qty: picked.get(l.line_id) ?? qtyText(l.pending_e3), rate: l.rate == null ? '' : String(l.rate), hsn_sac: l.hsn_sac ?? '',
      unit: l.unit ?? '', uqc: l.uqc ?? '', order_line_id: l.line_id,
    })));
  };
  const onKeyDown = e => {
    if (e.target.tagName === 'INPUT' && e.key !== 'Enter') return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setAt(i => Math.min(i + 1, rows.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setAt(i => Math.max(i - 1, 0)); }
    else if (e.key === ' ' && rows[at]) { e.preventDefault(); toggle(rows[at]); }
    else if (e.key === 'Enter') { e.preventDefault(); add(); }
  };

  return (
    <Modal open onClose={onClose} title="From orders" subtitle="↑/↓ move · Space ticks · Enter adds the ticked lines" size="lg"
      footer={<div className="flex justify-end gap-2"><Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button onClick={add} disabled={!chosen.length}>Add {chosen.length || ''} line{chosen.length === 1 ? '' : 's'}</Button></div>}>
      {lines == null ? <p className="py-8 text-center text-sm text-slate-400">Reading the orders…</p> : rows.length === 0 ? (
        <p className="py-8 text-center text-sm text-slate-500">This party has no open order with anything left to bill.</p>
      ) : (
        <div ref={list} tabIndex={0} onKeyDown={onKeyDown} className="overflow-x-auto rounded-2xl border border-slate-200/80 outline-none focus:ring-2 focus:ring-[#0A84FF]/30">
          <table className="w-full text-sm tabular-nums">
            <thead>
              <tr className="bg-slate-50/80 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                <th className="w-8 px-2 py-1.5" /><th className="px-2 py-1.5">Order</th><th className="px-2 py-1.5">Item</th><th className="px-2 py-1.5">Due</th>
                <th className="px-2 py-1.5 text-right">Pending</th><th className="px-2 py-1.5 text-right">Rate</th><th className="w-28 px-2 py-1.5 text-right">Bill now</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((l, i) => {
                const on = picked.has(l.line_id);
                return (
                  <tr key={l.line_id} onClick={() => { setAt(i); toggle(l); }}
                    className={`cursor-pointer border-t border-slate-100 ${i === at ? 'bg-[#0A84FF]/[0.06]' : ''}`}>
                    <td className="px-2 py-1.5"><input type="checkbox" tabIndex={-1} checked={on} readOnly aria-label={`Bill ${l.item_name}`} /></td>
                    <td className="whitespace-nowrap px-2 py-1.5 font-semibold">{l.order_no}<span className="ml-1 text-[11px] font-normal text-slate-400">{gaDateText(l.order_date)}</span></td>
                    <td className="px-2 py-1.5">{l.item_name}{l.description ? <span className="ml-1 text-[11px] text-slate-400">{l.description}</span> : null}</td>
                    <td className="whitespace-nowrap px-2 py-1.5">{gaDateText(l.due_date)}</td>
                    <td className="px-2 py-1.5 text-right">{qtyText(l.pending_e3)} <span className="text-[11px] text-slate-400">{l.unit ?? ''}</span></td>
                    <td className="px-2 py-1.5 text-right">{l.rate ?? ''}</td>
                    <td className="px-2 py-1.5 text-right" onClick={e => e.stopPropagation()}>
                      {on && <Input className="h-8 text-right" inputMode="decimal" value={picked.get(l.line_id)} aria-label="Quantity to bill"
                        onChange={e => { const v = e.target.value; setPicked(m => new Map(m).set(l.line_id, v)); }} />}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}
