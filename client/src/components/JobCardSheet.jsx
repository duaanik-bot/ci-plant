// The printable job-card traveler itself — ONE A4 sheet that walks the floor
// with the job: spec, materials issued, and the sign-off strip.
//
// This lives in its own component because the traveler is now printed from TWO
// places: /production/jobcard/:id (one card) and /production/jobcards/print
// (every card a planner ticked, stacked into one print run). Both render THIS,
// so a batch page can never drift from the single page — there is one layout,
// not a printed copy of a printed copy. Anything a traveler must say is said
// here; the pages around it own only the toolbar and the page breaks.
//
// Every specification lives in ONE block at the top, headed by the board the job
// is actually on. Spec used to be three separate blocks (Planning / Artwork /
// Product Master) and the board sat in the last of them — so the first thing a
// cutter read was the run list, and the board was the last. It reads spec-first
// now, headed by ONE "Board & cutting plan" block: the master spec, every board
// the job actually runs on, and the full cut plan for each — because the board a
// job is on and the way it gets cut are the same decision, and splitting them
// across the sheet made the cutter read the identity at the top and the numbers
// he executes at the bottom. Any disagreement with what the warehouse actually
// issued is called out in the same block.
import { fmt } from '../api.js';
import { shadeAge } from './ui.jsx';
import { scLabel } from '../pages/shade-cards/lifecycle.js';
import { boardUsed, pktText } from '../lib/boardUsed.js';
import { packets } from '../lib/boardMath.js';
import { colourDetailLines } from './PrintColour.jsx';
import ProductIdentity from './ProductIdentity.jsx';
import { DRIP_OFF_PLATE_SIZE, dripPlateStateLabel, hasDripOffCoating } from '../lib/plateInks.js';
import JobCardFluenceRx from './fluence/JobCardFluenceRx.jsx';
import JobCardPartsBand from './JobCardPartsBand.jsx';
import { PASTING_NO_BOARD_TEXT, printedSpecGroups } from '../lib/cartonParts.js';
import { cardUnitMismatch } from '../lib/sheetUnits.js';
import UnitMismatchBanner from './UnitMismatchBanner.jsx';

// One group inside the single spec block: a faint full-width caption, then its
// fields on the shared 4-column grid. Captions keep the merged block scannable
// without paying for three separate block headers.
function Group({ title, rows }) {
  return (
    <>
      <div className="jc-cap col-span-4 mt-1 border-b border-gray-200 pb-0.5 text-[9px] font-bold uppercase tracking-[0.18em] text-gray-400">
        {title}
      </div>
      {rows.map(([k, v]) => (
        <div key={k}>
          <div className="text-[10px] font-bold uppercase tracking-wide text-gray-400">{k}</div>
          <div className="font-semibold text-gray-900">{v ?? '—'}</div>
        </div>
      ))}
    </>
  );
}

export default function JobCardSheet({ jc }) {
  const t = (fam) => (jc.tools || []).filter(x => x.family === fam);
  const block = t('block')[0];
  // Shade card is LIVE from the Shade Card Management module (jc.shade_card):
  // number, revision, approval status and colour details flow straight onto the
  // traveler so the floor prints against the approved card, never a stale copy.
  const shade = jc.shade_card;
  // Shade-card age on the printed traveler — plain text (the chip is UI-only).
  // The module's creation date wins; the master date is the fallback.
  const shadeAgeInfo = shadeAge(shade?.creation_date || jc.shade_card_date);
  const shadeCardAgeText = shadeAgeInfo
    ? `${shadeAgeInfo.days} days (${shadeAgeInfo.label})${shadeAgeInfo.expired ? ' — EXPIRED' : ''}`
    : '—';
  // scLabel, not fmt.title: the four statuses read as plant English ("Sent to
  // Customer"), which fmt.title would render as "Sent To Customer". The old
  // "· Rev N" suffix is gone with the shade-card revision counter — it is no
  // longer maintained, so it printed "Rev 0" on every traveler in the plant.
  const scStatusText = shade ? scLabel(shade.status) : '—';

  const board = boardUsed(jc);
  // A carton made in parts (the band under the number says which card this is).
  // Its PASTING card uses no board: it pastes the pieces its parts' cards cut,
  // printed and die-cut on their own boards, so it has no cutting plan and no
  // parent sheets — its sheets_issued counts cartons (production.js JC_VIEW).
  // A PART card counts pieces: its line's qty is the carton's qty × its pieces
  // per carton. Every other card prints exactly as it did.
  const pasting = !!jc.is_assembly;
  const qtyUnit = jc.part_of_line_id ? 'pcs' : 'cartons';
  // CI-JC-0991: the card printed "1:1" beside "No. of Cuts 2". When the sheet
  // figures do not add up the card prints the red banner INSTEAD of them —
  // a cutter must not be able to read a number off a card that contradicts
  // itself (lib/sheetUnits.js).
  const unitMismatch = pasting ? null : cardUnitMismatch(jc);
  const MASKED = 'DO NOT CUT — see red banner';

  // The cut plan rows behind the Board & cutting plan block — every job with a
  // cutting stage gets them, single-board included, so the operator executes
  // straight off the paper with no ambiguity. Mixed job: one row per
  // jc.board_mix row (already enriched server-side with cut geometry — see
  // production.js's attachBoardMix/helpers.js's cutLayout). Single-board job:
  // one row built from the card's own effective board/child, using
  // jc.cut_layout — the same geometry function, so a solo job's arrangement
  // can never disagree with a mixed job's.
  const mixRows = jc.board_mix || [];
  // A mix row's cuts are the CHOSEN count (job_board_mix.ups — the planner may
  // take fewer than the board's natural fit and bank the strip), so the paper
  // must print ups first and fall back to the derived geometry only when a row
  // somehow carries none. A single-board job has no chosen count and keeps the
  // derived cut_layout, exactly as before.
  const cutsOf = r => (+r.ups > 0 ? +r.ups : r.cut?.count > 0 ? r.cut.count : null);
  // Every row carries the three counts the floor works in — packets (how the
  // store holds it), parent sheets (what goes on the guillotine) and child
  // sheets (what comes off) — so nobody converts in their head at the machine.
  const withCounts = r => {
    const cuts = cutsOf(r);
    return {
      ...r,
      cuts,
      packets: packets({ sheets_per_packet: r.sheets_per_packet }, r.sheets),
      child: cuts > 0 ? Math.round(Number(r.sheets || 0) * cuts) : null,
    };
  };
  const cutRows = (mixRows.length
    ? mixRows.map(r => ({ material_id: r.material_id, board_name: r.board_name, sheet_l: r.sheet_l, sheet_w: r.sheet_w, sheets: r.sheets, ups: r.ups, cut: r.cut, reason: r.reason, sheets_per_packet: r.sheets_per_packet }))
    : [{ board_name: board?.name, sheet_l: jc.sheet_l, sheet_w: jc.sheet_w, sheets: jc.sheets_issued, cut: jc.cut_layout, reason: null, sheets_per_packet: jc.sheets_per_packet }]
  ).map(withCounts);
  // The substitution REASON is deliberately not printed here. It is a planning
  // decision the planner records and the Board Mix panel keeps; the operator at
  // the guillotine needs the sizes and counts, not the why.
  const sheetSize = (l, w) => (l ? `${l}×${w}"` : '—');
  // Every board on a job cuts to the SAME finished child sheet — that is what
  // makes them substitutes at all — so this is one value, printed per row.
  const childSize = sheetSize(jc.child_l, jc.child_w);

  // The single yield line — meaningless across a mix, where each pile cuts at
  // its own count: point at the per-pile instructions instead of printing one
  // board's figure as though it were the job's. A ONE-board mix keeps the
  // single line but reads its CHOSEN cuts — children_per_parent froze the
  // natural fit at card creation, and the planner may have taken fewer.
  const yieldTxt = mixRows.length > 1
    ? 'per board — see cutting plan above'
    : (() => {
        const cpp = mixRows.length === 1 ? (cutsOf(mixRows[0]) || jc.children_per_parent) : jc.children_per_parent;
        return cpp > 1 ? `${cpp} print sheets / parent` : '1:1';
      })();

  // The banked-strip instructions per pile, line cards only: the v2
  // leftover_plan rows ({material_id, cuts, strip:{l,w}, strips_per_parent,
  // est_sheets} — orders.js's plan-save writes them, the cutting completion
  // confirms them). A run's banking is recorded by its LO-PLAN-RUN batches, so
  // its card prints no strip line here. Legacy single-board plans (no version)
  // keep their existing silence — this block is the mix wave's addition.
  const loPlanRaw = typeof jc.leftover_plan === 'string' ? JSON.parse(jc.leftover_plan) : jc.leftover_plan;
  const bankRows = loPlanRaw?.version === 2 && Array.isArray(loPlanRaw.rows) ? loPlanRaw.rows : [];
  const bankFor = materialId => bankRows.find(b => Number(b.material_id) === Number(materialId)) || null;

  // Who is on the press. Print Planning sets the press operator on the PRINTING
  // stage when it assigns the machine, so that is the authoritative name — the
  // card's own machine_name says which press, this says who is standing at it.
  // Trimmed: operator names are free-typed and often carry a trailing space.
  const pressOperator = (jc.stages || []).find(s => s.stage === 'printing')?.operator?.trim() || null;
  const cutTotalSheets = cutRows.reduce((s, r) => s + Number(r.sheets || 0), 0);
  const cutTotalOutput = cutRows.reduce((s, r) => s + Number(r.child || 0), 0);
  // Packets total only when every row could be converted — a board with no
  // sheets_per_packet on its master would otherwise silently under-report the
  // pile the storeman has to pull.
  const cutTotalPackets = cutRows.every(r => r.packets != null)
    ? cutRows.reduce((s, r) => s + r.packets, 0)
    : null;

  // Parent sheet lives in the board band above — it is part of the board's
  // identity, not a separate fact — so it is deliberately absent here.
  const sheet = [
    ['Coating / Lamination', jc.coating && jc.coating !== 'none' ? fmt.title(jc.coating) : 'None'],
    // The drip-off varnish mask, for the coating line reading this paper: its
    // size (own default 560 x 670, whatever the ink set runs), where it stands,
    // and the physical plate once one is matched. A drip carton with no plate
    // paperwork yet still says the mask is REQUIRED — the paper walks the floor,
    // and coating cannot run without it. Single use; it never returns to the rack.
    ...(jc.dripoff_plate || hasDripOffCoating(jc) ? [[
      'DRIP OFF Plate',
      jc.dripoff_plate
        ? [jc.dripoff_plate.plate_size || DRIP_OFF_PLATE_SIZE,
          dripPlateStateLabel(jc.dripoff_plate.status),
          jc.dripoff_plate.asset_number || null].filter(Boolean).join(' · ')
        : `Required · ${DRIP_OFF_PLATE_SIZE} — not on a Plate PR yet`,
    ]] : []),
    ['Print Sheet', jc.child_l ? `${jc.child_l}×${jc.child_w}"` : '—'],
    ['Ups / Print Sheet', jc.ups],
    ['Print Sheets / Parent', unitMismatch ? MASKED : yieldTxt],
  ];
  const planning = [
    ['Ordered Qty', `${fmt.num(jc.line_qty)} ${qtyUnit}`],
    ['Planned Qty', fmt.num(jc.qty_planned)],
    // What the plant actually made. Zero until the last stage closes, so it
    // reads as a dash on a card that has not run rather than a misleading 0.
    ['Qty Produced', jc.qty_produced ? `${fmt.num(jc.qty_produced)} ${qtyUnit}` : '—'],
    // A pasting card issues no parent sheets: what it starts with is the cartons
    // its parts make together — its planned sets.
    pasting ? ['Cartons to Paste', fmt.num(jc.qty_planned)] : ['Parent Sheets Issued', unitMismatch ? MASKED : fmt.num(jc.sheets_issued)],
    ['Sheets Required', jc.sheets_required != null ? fmt.num(jc.sheets_required) : '—'],
    // The press AND who is on it. Print Planning assigns both together, so a
    // card naming the machine without the operator sends the floor asking.
    ['Press', pressOperator ? `${jc.machine_name || '—'} · ${pressOperator}` : (jc.machine_name || '—')],
    ['Planned Date', fmt.date(jc.planned_date) || '—'],
    ['Delivery', fmt.date(jc.delivery_date)],
  ];
  const artwork = [
    ['Customer Approval', jc.artwork_customer_ok ? 'Approved' : 'Pending'],
    ['QA Approval', jc.artwork_qa_ok ? 'Approved' : 'Pending'],
    ['Lock', jc.artwork_locked ? 'Locked' : 'Open'],
    ['Shade Card No', shade?.sc_number || jc.shade_card_number || '—'],
    ['Shade Approval', scStatusText],
    ['Shade Card Age', shadeCardAgeText],
    ['Shade Ref', shade?.print_reference || shade?.colour_details || '—'],
    ['Block No', jc.block_number || block?.code || '—'],
    ['Output No', jc.output_number || '—'],
    ['Emboss', jc.emboss ? 'Yes' : 'No'],
    ['Leafing', jc.leafing ? 'Yes' : 'No'],
    ...(jc.leafing ? [['Leafing Colour', jc.leafing_colour ? fmt.title(jc.leafing_colour) : '—']] : []),
  ];
  // Where this carton was printed, for a card that has SPLIT off a gang. The
  // traveler is the paper that walks the floor after die cutting, so it is the
  // one document that has to carry the run forward — the sheet it came off is
  // no longer standing next to it. Absent on parents and solo jobs.
  const runMates = [...new Set((jc.gang_run_mates || []).map(m => m.product_name).filter(Boolean))];
  const product = [
    ['Product Code', jc.product_code],
    ['Artwork Code', jc.party_artwork_code || '—'],
    ['Party Item Code', jc.party_item_code || '—'],
    ...(runMates.length ? [['Printed In', `${jc.gang_number} — one sheet with ${runMates.join(' + ')}`]] : []),
    ['Carton Size', jc.size || '—'],
    ['Pasting', jc.pasting_type ? fmt.title(jc.pasting_type) : '—'],
    ['Die', jc.die_number ? `#${jc.die_number}${jc.die_location ? ` · ${jc.die_location}` : ''}` : '—'],
  ];
  // Printing Specifications — this is the sheet the press physically holds, so
  // it carries the whole build (which inks, how many, which Pantone, which
  // metallic), not a derived "4C". It could not before: JC_VIEW never selected
  // colour_type, so Planning captured the spec and the traveler dropped it.
  const printing = colourDetailLines(jc);

  // The groups this card prints, in the order they are read. A pasting card
  // leaves out what belongs to its parts' cards — Sheet & Finish, Printing
  // Specifications, and the Planned Qty / Sheets Required / Press rows of
  // Planning (cartonParts.js printedSpecGroups holds that one rule). Every
  // other card prints all of them, exactly as before.
  const specGroups = printedSpecGroups(jc, [
    { title: 'Sheet & Finish', rows: sheet },
    { title: 'Product', rows: product },
    ...(printing.length > 0 ? [{ title: 'Printing Specifications', rows: printing }] : []),
    { title: 'Artwork', rows: artwork },
    { title: 'Planning', rows: planning },
  ]);

  return (
    // The jc-* classes are inert everywhere except a PHONE-width modal: they are
    // matched only under index.css's @container cimodal rules, and the print
    // pages render outside any cimodal container, so paper cannot change.
    <div className="jc-sheet rounded-2xl border border-slate-200 bg-white p-8 shadow-card print:border-0 print:shadow-none">
      {/* Header */}
      <div className="jc-head flex items-start justify-between border-b-2 border-ink-900 pb-4">
        <div>
          <div className="text-[10px] font-bold uppercase tracking-[0.2em] text-brand-600">
            {jc.gang_parent ? (jc.run_kind === 'merge' ? 'Combined Run Job Card' : 'Gang Production Job Card') : 'Production Job Card'}
          </div>
          {/* The number and the product name are read together on the floor, at
              the same 20px — the number came down a step from text-2xl, the name
              up from ProductIdentity's compact text-xs. The WEIGHT is what
              separates them now, and it points at the product: the name is what
              an operator is looking for, the number is how it is filed.

              `!font-bold` is important for the same reason the size once was, in
              a property `declaresFontSize` does not cover: Tailwind emits the
              font-weight utilities ALPHABETICALLY, so `.font-semibold` — which
              ProductIdentity always sets — lands after every other weight and
              beats all of them. There is no plain class that can win here. The
              `font-semibold` is left in place deliberately: a group-hover rule
              elsewhere keys on it to tint the name. */}
          <h1 className="mt-1 text-xl font-normal tracking-tight text-ink-900">{jc.jc_number}</h1>
          <JobCardPartsBand jc={jc} />
          <div className="mt-0.5 text-sm text-gray-600">
            {jc.gang_parent && jc.gang_members?.length
              ? jc.run_kind === 'merge'
                ? (
                  <div>
                    <ProductIdentity row={jc} compact nameClassName="text-[20px] !font-bold leading-tight" codesClassName="max-w-[320px]" />
                    <span>{jc.gang_number} · {jc.gang_members.length} sales orders as one run (no split)</span>
                  </div>
                )
                : `${jc.gang_number} — ${jc.gang_members.length} jobs on one run (until die cutting)`
              : <ProductIdentity row={jc} compact nameClassName="text-[20px] !font-bold leading-tight" codesClassName="max-w-[320px]" />}
          </div>
        </div>
        {/* A carton-in-parts card's band (JobCardPartsBand) is a long line. Beside
            it this column is capped, and never narrower than its PO line, which
            is kept whole: it gives way to the band down to that line, a long
            customer name wraps inside it as on any card, and "Released <date>"
            never drops to a line of its own. Every other card's header is
            exactly as it was. */}
        <div className={`jc-head-right ${jc.carton_parts ? 'min-w-min max-w-[15rem] ' : ''}text-right text-xs text-gray-600`}>
          <div className="text-sm font-extrabold text-ink-900">COLOUR IMPRESSIONS</div>
          {/* A run card serves SEVERAL sales orders — the anchor member's
              customer/PO presented as "the" value would lie to the floor.
              Name the run and point at its per-order table below instead. */}
          {jc.gang_parent && jc.gang_members?.length ? (
            <>
              <div>Customers: <b>{[...new Set(jc.gang_members.map(m => m.customer_name))].join(', ')}</b></div>
              <div>{jc.gang_members.length} sales orders — see the run table below · Released {fmt.date(jc.created_at)}</div>
            </>
          ) : (
            <>
              <div>Customer: <b>{jc.customer_name}</b></div>
              <div className={jc.carton_parts ? 'whitespace-nowrap' : undefined}>PO: <b>{jc.po_number}</b> · Released {fmt.date(jc.created_at)}</div>
            </>
          )}
          <div className="mt-1 inline-flex gap-1.5">
            <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-bold uppercase">{jc.status}</span>
            {jc.finalised_at && <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold uppercase text-emerald-700">Finalised</span>}
          </div>
        </div>
      </div>

      <UnitMismatchBanner mismatch={unitMismatch} className="mt-4" />

      {/* Job Specification — ALL of it, at the top, board first. */}
      <div className="mt-5">
        <div className="jc-caphead mb-2 flex items-baseline justify-between border-b-2 border-gray-300 pb-1">
          <div className="text-[10px] font-bold uppercase tracking-[0.18em] text-brand-600">Job Specification</div>
          <div className="text-[10px] text-gray-400">
            Product #{jc.product_id} · Plan {fmt.date(jc.planned_date) || '—'} · Artwork {jc.artwork_locked ? 'Locked' : 'Open'}
          </div>
        </div>

        {/* Board & Cutting Plan — ONE section, boxed, above every other field.
            The board a job runs on and the way it is cut are the same
            decision, and splitting them across the card meant the cutter read
            the identity at the top and the executable numbers at the bottom.
            Everything the guillotine needs is here: which boards, what size
            they are, what they cut to, how many cuts, and the three counts —
            packets pulled, parents on the machine, children off it.
            A pasting card has none of it: the box a storeman reads for his
            packets says so, rather than printing the carton's master board and
            a cut plan counted in cartons. The band above names the part cards. */}
        {pasting ? (
          <div data-no-board="assembly" className="mb-3 rounded border-2 border-ink-900 px-3 py-2">
            <div className="text-[9px] font-bold uppercase tracking-[0.18em] text-gray-500">Board &amp; cutting plan</div>
            <div className="mt-1 text-sm font-bold text-ink-900">{PASTING_NO_BOARD_TEXT}</div>
          </div>
        ) : (
        <div className="mb-3 rounded border-2 border-ink-900 px-3 py-2">
          <div className="jc-caphead flex items-baseline justify-between gap-3">
            <div className="text-[9px] font-bold uppercase tracking-[0.18em] text-gray-500">Board &amp; cutting plan</div>
            <div className="text-[9px] font-bold uppercase tracking-[0.18em] text-gray-500">
              {board?.differsFromMaster ? 'Job board — not the master' : 'Product master board'}
              {mixRows.length > 1 && ` · ${jc.board_mix_phase === 'plan' ? 'As planned' : 'As issued'} · ${mixRows.length} boards`}
            </div>
          </div>

          {/* The master spec first — what the carton is specced on — so the
              difference reads before the boards, not as a footnote after. */}
          <div className="mt-1 text-xs text-gray-600">
            Product master specs <b className="text-ink-900">{board?.masterName || board?.name || '—'}</b>
            {board?.differsFromMaster
              ? ' — this job was moved onto the board(s) below in Planning.'
              : ' — this job runs on its master board.'}
          </div>

          {unitMismatch ? (
            <div className="mt-2 text-sm font-black uppercase text-red-700">
              Cutting plan withheld — the sheet figures do not add up. Do not cut; call Planning.
            </div>
          ) : (<>
          {/* On a phone the seven columns pan inside jc-xscroll rather than
              reflow — squeezed to 340px an auto table drives every column to
              min-content and reads as broken. The printed column set is kept. */}
          <div className="jc-xscroll">
          <table className="mt-2 w-full text-xs [&_td]:pr-3 [&_th]:pr-3 [&_td:last-child]:pr-0 [&_th:last-child]:pr-0">
            <thead><tr className="border-b border-gray-300 text-left text-[9px] font-bold uppercase tracking-wide text-gray-500">
              {/* Read left to right as the work happens: pull this board at
                  this parent size — that many packets, that many parent
                  sheets — make this many cuts, and you get this child size,
                  that many child sheets. Every size sits beside its own
                  counts instead of both sizes bunching at the front. */}
              <th className="py-1">Board</th>
              <th className="w-[13%] py-1 text-right">Parent Size</th>
              <th className="w-[10%] py-1 text-right">Packets</th>
              <th className="w-[13%] py-1 text-right">Parent Sheets</th>
              <th className="w-[11%] py-1 text-right">No. of Cuts</th>
              <th className="w-[12%] py-1 text-right">Cut To</th>
              <th className="w-[13%] py-1 text-right">Child Sheets</th>
            </tr></thead>
            <tbody>
              {cutRows.map((r, n) => (
                <tr key={n} className="border-b border-gray-100">
                  <td className="py-1.5 font-extrabold text-ink-900">{r.board_name || '—'}</td>
                  <td className="py-1.5 text-right font-semibold tabular-nums">{sheetSize(r.sheet_l, r.sheet_w)}</td>
                  <td className="py-1.5 text-right font-bold tabular-nums">{pktText(r.packets) ?? '—'}</td>
                  <td className="py-1.5 text-right font-bold tabular-nums">{fmt.num(r.sheets)}</td>
                  {/* Just the count — the CHOSEN cuts on a mix row (ups),
                      the derived layout on a solo job. The (across × down)
                      arrangement and rotated flag were noise at the machine. */}
                  <td className="py-1.5 text-right tabular-nums">{r.cuts == null ? '—' : fmt.num(r.cuts)}</td>
                  <td className="py-1.5 text-right font-semibold tabular-nums">{childSize}</td>
                  <td className="py-1.5 text-right font-bold tabular-nums">{r.child != null ? fmt.num(r.child) : '—'}</td>
                </tr>
              ))}
            </tbody>
            {cutRows.length > 1 && (
              <tfoot>
                <tr className="font-extrabold text-ink-900">
                  <td className="py-1.5" colSpan={2}>Total — {cutRows.length} boards</td>
                  <td className="py-1.5 text-right tabular-nums">{pktText(cutTotalPackets) ?? '—'}</td>
                  <td className="py-1.5 text-right tabular-nums">{fmt.num(cutTotalSheets)}</td>
                  <td className="py-1.5" colSpan={2} />
                  <td className="py-1.5 text-right tabular-nums">{fmt.num(cutTotalOutput)}</td>
                </tr>
              </tfoot>
            )}
          </table>
          </div>

          {/* The cutter's actual work order on a mixed job — one instruction
              per pile, in plant words, with the banked strip named where the
              planner decided one. The table above carries the full counts;
              these lines are what the man at the guillotine executes. A
              one-board mix shows them only when a strip is banked — the lone
              table row already says everything else. */}
          {(mixRows.length > 1 || (mixRows.length === 1 && bankFor(cutRows[0]?.material_id))) && (
            <div className="mt-2 border-t border-gray-200 pt-1.5">
              <div className="text-[9px] font-bold uppercase tracking-[0.18em] text-gray-500">
                Cutting instructions{mixRows.length > 1 ? ' — each pile is its own count' : ''}
              </div>
              {cutRows.map((r, n) => {
                const bank = bankFor(r.material_id);
                const est = bank ? Math.round((bank.strips_per_parent || 1) * (+bank.est_sheets || 0)) : 0;
                return (
                  <div key={n} className="mt-0.5 text-xs text-ink-900">
                    <b>{r.board_name}</b> — {fmt.num(r.sheets)} parents × {r.cuts == null ? '—' : fmt.num(r.cuts)} cuts
                    {r.child != null && <> = {fmt.num(r.child)} child sheets</>}
                    {bank && (
                      <span className="font-bold"> · bank strip {bank.strip?.l}×{bank.strip?.w}″ ≈ {fmt.num(est)}</span>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          </>)}

          {board?.issuedElsewhere.map(m => (
            <div key={m.material_id} className="mt-1 text-xs font-bold text-gray-900">
              ⚠ Issued from <b>{m.name}</b> — {fmt.num(m.qty)} {m.unit} actually consumed.
            </div>
          ))}
        </div>
        )}

        <div className="jc-spec grid grid-cols-4 gap-x-6 gap-y-2.5 text-sm">
          {specGroups.map(g => <Group key={g.title} title={g.title} rows={g.rows} />)}
        </div>
      </div>

      {/* Gang run — every product travelling on this one physical card.
          The run stays combined through cutting → printing → die cutting,
          then splits into product-specific child job cards. */}
      {jc.gang_parent && jc.gang_members?.length > 0 && (
        <div className="mt-5">
          <div className="mb-1 flex items-baseline justify-between">
            <div className="text-[10px] font-bold uppercase tracking-[0.18em] text-brand-600">Gang Run — {jc.gang_number}</div>
            <div className="text-[10px] text-gray-400">travels together · separates after die cutting</div>
          </div>
          <div className="jc-xscroll">
          <table className="w-full text-xs">
            <thead><tr className="border-b border-gray-200 text-left text-[10px] font-bold uppercase text-gray-400">
              <th className="py-1">Product</th>
              <th className="py-1">Customer</th><th className="py-1">PO</th>
              <th className="py-1 text-right">Qty (pcs)</th><th className="py-1 text-right">Print Sheets</th>
            </tr></thead>
            <tbody>
              {jc.gang_members.map((m, n) => (
                <tr key={n} className="border-b border-gray-50">
                  <td className="py-1.5">
                    <ProductIdentity row={m} compact codesClassName="max-w-[260px]" />
                  </td>
                  <td className="py-1.5">{m.customer_name}</td>
                  <td className="py-1.5">{m.po_number}</td>
                  <td className="py-1.5 text-right tabular-nums">{fmt.num(m.qty)}</td>
                  <td className="py-1.5 text-right tabular-nums">{m.sheets_required != null ? fmt.num(m.sheets_required) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </div>
      )}

      {/* Material Issued — compact traceability strip */}
      {jc.issues?.length > 0 && (
        <div className="mt-5">
          <div className="mb-1 text-[10px] font-bold uppercase tracking-wide text-gray-400">Material Issued (FIFO)</div>
          <div className="jc-xscroll">
          <table className="w-full text-xs">
            <thead><tr className="border-b border-gray-200 text-left text-[10px] font-bold uppercase text-gray-400">
              <th className="py-1">Material</th><th className="py-1">Batch</th>
              <th className="py-1 text-right">Qty</th><th className="py-1 text-right">Issued On</th>
            </tr></thead>
            <tbody>
              {jc.issues.map((i, n) => (
                <tr key={n} className="border-b border-gray-50">
                  <td className="py-1.5">{i.material_name}</td>
                  <td className="py-1.5 font-mono">{i.batch_no || '—'}</td>
                  <td className="py-1.5 text-right tabular-nums">{fmt.num(Math.abs(i.qty))} {i.unit}</td>
                  <td className="py-1.5 text-right tabular-nums">{fmt.date(i.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </div>
      )}

      {/* Sign-off */}
      <div className="jc-sign mt-10 grid grid-cols-3 gap-8 text-center text-xs text-gray-500">
        <div className="border-t border-gray-300 pt-2">Planned By</div>
        <div className="border-t border-gray-300 pt-2">Finalised By</div>
        <div className="border-t border-gray-300 pt-2">QA Release</div>
      </div>

      {/* Fluence only: the prescription page, product-wise, on its own printed
          page. Renders nothing — and asks for nothing — on any other card. */}
      <JobCardFluenceRx jc={jc} />
    </div>
  );
}
