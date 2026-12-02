// Does this job card contradict itself on sheet units? The card prints the cut
// count twice — "Print Sheets / Parent" (jc.children_per_parent, stamped at
// mint) and the cutting plan's "No. of Cuts" (jc.cut_layout, measured live) —
// and CI-JC-0991 went to the floor printing 1:1 in one and 2 in the other,
// with 2,725 parent sheets for 2,725 print sheets. Nobody at the plant checks a
// card against itself, so the card does: when the numbers disagree it shows
// UNIT MISMATCH — DO NOT CUT instead of the figures.
//
// Two sources, either is enough:
//   1. jc.sheet_units — the server's verdict (helpers.js cardSheetUnits), the
//      very judgement mint, finalise and the cutting-start issue refuse by.
//   2. the card's OWN printed figures, so even a card served without (1) — an
//      old API, a cached response — cannot print two cut counts quietly:
//      the single-board cut plan's cuts against children_per_parent, and the
//      parent sheets × cuts against the print sheets required.
// Cards that count cartons (a pasting card, a card split off a run after die
// cutting) and mixed-board cards (each pile has its own cuts — the server
// judges those) are left to the server.

const n = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
const num = v => Math.round(Number(v)).toLocaleString('en-IN');

export function cardUnitMismatch(jc) {
  if (!jc) return null;
  const su = jc.sheet_units;
  if (su && su.ok === false) return { message: su.message || 'UNIT MISMATCH', source: 'server', problems: su.problems || [] };
  if (jc.is_assembly || jc.parent_job_card_id) return null;
  if ((jc.board_mix || []).length) return null;

  const problems = [];
  const cpp = n(jc.children_per_parent);
  const cut = jc.cut_layout;
  // cutLayout answers basis:null when either sheet is unsized.
  if (cut && cut.basis != null && Number.isFinite(cpp) && n(cut.count) > 0 && n(cut.count) !== cpp) {
    problems.push(`the card says ${cpp} print sheet${cpp === 1 ? '' : 's'} per parent, but its cutting plan cuts ${cut.count}`);
  }
  const parents = n(jc.sheets_issued), need = n(jc.sheets_required);
  const cuts = cut && cut.basis != null && n(cut.count) > 0 ? n(cut.count) : cpp;
  const cutDone = (jc.stages || []).some(s => s.stage === 'cutting' && s.status === 'completed');
  if (!cutDone && parents > 0 && need > 0 && cuts >= 1 && parents * cuts < need) {
    problems.push(`${num(parents)} parent sheets × ${cuts} = ${num(parents * cuts)} print sheets, short of the ${num(need)} required`);
  }
  // Too MANY is judged here only when the server sent no verdict: an answered
  // over-issue alarm or an extra-sheet request is a recorded decision the card
  // alone cannot see, and the server's verdict already allows for it. Past
  // the alarm's own 15% band plus one parent of rounding.
  if (su === undefined && !cutDone && parents > 0 && need > 0 && cuts >= 1
    && parents * cuts > need * 1.15 + cuts) {
    problems.push(`${num(parents)} parent sheets × ${cuts} = ${num(parents * cuts)} print sheets for ${num(need)} required`);
  }
  if (!problems.length) return null;
  return { message: `UNIT MISMATCH — ${jc.jc_number}: ${problems.join('; ')}`, source: 'card', problems };
}
