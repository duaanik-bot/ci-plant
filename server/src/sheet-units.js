// THE SHEET-UNIT INVARIANT — one rule, every door that writes or issues board.
//
//   parent sheets × cuts per parent  =  print (child) sheets the job needs
//
// order_lines.sheets_required is a CHILD print-sheet count; parent_sheets_
// required, job_cards.sheets_issued and every board issue are PARENT sheets.
// They are joined by the cuts per parent (childFit's count, the card's
// children_per_parent). Get the cuts wrong and every other figure still agrees
// with it — the plan, the over-issue alarm, the card, the store issue — which
// is why this went to the floor three times before anything refused it:
//
//   CI-JC-0050  (Aug 2026)  readiness() measured on a parent the board could
//                           not yield → 1 cut where the board gives 2.
//   CI-JC-0335  (Sep 2026)  the gang/merge lock, same shape, four runs.
//   CI-JC-0991  (Nov 2026)  SW-066 was planned on 25 Nov with NO child size on
//                           the master. childFit answered "1, unsized", the lock
//                           wrote 2,725 child → 2,725 parent, the card copied
//                           it, and 2,725 parent sheets of FBB 20×38 were issued
//                           for a job that needs 1,363. The sizes were typed in
//                           two minutes after the card was finalised, so the
//                           printed card said "Cuts 2 · Child sheets 5,450"
//                           beside "Print sheets / parent 1:1" — and nobody at
//                           the plant is there to notice a card contradicting
//                           itself. The system has to.
//
// So the rule is checked by the system at every door (plan save/lock, run
// lock, re-derives, card mint, finalise, cutting-start issue) through THIS
// function, and the same verdict prints a red banner on the card. Pure: no
// database, no helpers import (helpers.js imports this), so the client twin
// (client/src/lib/sheetUnits.js) can mirror it and sheet-units.test.js can pin
// both.
//
// THE AREA CROSS-CHECK does not use childFit at all: a parent of area PA cut
// into k print sheets of area CA wastes PA − k·CA, so PA / (k·CA) must sit in
// [1.0, 1.6]. Below 1.0 the cut count is impossible (more print sheet than
// board). Above 1.6 more than a third of every parent is thrown away, which is
// almost always a wrong cut count rather than a real layout — CI-JC-0991 read
// 760 / 323 = 2.35. A genuinely poor layout is let through ONLY when a sized
// childFit on the same two sheets agrees with the cut count, so the check stays
// independent exactly where it matters: when the fit itself is the thing in
// doubt (unsized, stale, or typed), the area alone decides.

export const SHEET_UNITS = 'SHEET_UNITS';
export const AREA_FLOOR = 1.0;
export const AREA_CEILING = 1.6;
const EPS = 1e-9;

const num = v => Math.round(Number(v)).toLocaleString('en-IN');
const pos = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
const sheetOf = p => ({ l: pos(p?.sheet_l), w: pos(p?.sheet_w) });
const childOf = c => ({ l: pos(c?.child_l), w: pos(c?.child_w) });
const size = s => (s.l && s.w ? `${+s.l}×${+s.w}"` : 'unsized');
const cutsWord = k => `${k} cut${k === 1 ? '' : 's'}`;

// The sizes a cut count needs and does not have, in plant words. Empty when
// both are on file.
export function missingSizes(parent, child) {
  const out = [];
  const c = childOf(child), p = sheetOf(parent);
  if (!c.l || !c.w) out.push('the print (child) sheet size');
  if (!p.l || !p.w) out.push('the parent sheet size');
  return out;
}

// PA / (cuts × CA) — how much parent area each print sheet costs, as a ratio.
// null when either size is missing or the cut count is not a positive number.
export function cutAreaRatio(parent, child, cpp) {
  const p = sheetOf(parent), c = childOf(child);
  const k = Number(cpp);
  if (!p.l || !p.w || !c.l || !c.w || !(k >= 1)) return null;
  return (p.l * p.w) / (k * c.l * c.w);
}

// The verdict. Every argument but ref/childSheets/parentSheets/cpp is optional;
// a check runs only when its inputs are present.
//   childSheets   print sheets the job needs (incl. wastage)
//   parentSheets  parent sheets planned / on the card / being issued
//   cpp           cuts per parent the figure was worked out with
//   liveFit       childFit(parent, child) as it stands NOW (sized, count)
//   parent/child  { sheet_l, sheet_w } / { child_l, child_w } for the area check
//   allowance     parent sheets above the exact figure that are a recorded
//                 decision (an acknowledged over-issue, an issue override)
export function sheetUnitsVerdict({
  ref = null, childSheets, parentSheets, cpp, liveFit = null,
  parent = null, child = null, allowance = 0,
} = {}) {
  const problems = [];
  const k = Number(cpp);
  const c = Math.round(Number(childSheets));
  // Absent (null/blank) means "not judged here", never zero.
  const p = parentSheets == null || parentSheets === '' ? NaN : Math.round(Number(parentSheets));
  const kOk = Number.isInteger(k) && k >= 1;
  const ps = sheetOf(parent), cs = childOf(child);

  if (liveFit && !liveFit.sized) {
    const miss = missingSizes(parent, child);
    problems.push({ code: 'unsized',
      text: `the cuts per parent sheet cannot be worked out — ${miss.length ? miss.join(' and ') : 'a sheet size'} is not on file` });
  }
  if (!kOk) {
    problems.push({ code: 'cpp_invalid', text: `the cuts per parent sheet (${cpp ?? 'blank'}) is not a whole number of 1 or more` });
  } else if (liveFit?.sized && liveFit.count !== k) {
    problems.push({ code: 'cpp_stale',
      text: `the figures use ${cutsWord(k)} per parent sheet, but a ${size(ps)} parent cuts ${liveFit.count} print sheets of ${size(cs)}` });
  }

  let expected = null;
  if (kOk && c > 0 && Number.isFinite(p)) {
    expected = Math.ceil(c / k);
    const allow = Math.max(0, Math.round(Number(allowance) || 0));
    if (p < expected) {
      problems.push({ code: 'parents_short',
        text: `${num(p)} parent sheets × ${cutsWord(k)} = ${num(p * k)} print sheets, short of the ${num(c)} the job needs (${num(expected)} parent sheets)` });
    } else if (p > expected + allow) {
      problems.push({ code: 'parents_over',
        text: `${num(p)} parent sheets × ${cutsWord(k)} = ${num(p * k)} print sheets for a job that needs ${num(c)} — ${num(p - expected)} parent sheets too many (needs ${num(expected)})` });
    }
  }

  const ratio = kOk ? cutAreaRatio(parent, child, k) : null;
  if (ratio != null) {
    const most = Math.floor((ps.l * ps.w) / (cs.l * cs.w) + EPS);
    if (ratio < AREA_FLOOR - EPS) {
      problems.push({ code: 'area_low',
        text: `a ${size(ps)} parent cannot hold ${k} print sheets of ${size(cs)} — its area allows ${most} at most` });
    } else if (ratio > AREA_CEILING + EPS && !(liveFit?.sized && liveFit.count === k)) {
      problems.push({ code: 'area_high',
        text: `${cutsWord(k)} per ${size(ps)} parent throws away ${Math.round((1 - 1 / ratio) * 100)}% of every sheet for ${size(cs)} print sheets — the area allows ${most}; the cut count looks wrong` });
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    expected_parents: expected,
    area_ratio: ratio == null ? null : Math.round(ratio * 100) / 100,
    message: problems.length
      ? `UNIT MISMATCH${ref ? ` — ${ref}` : ''}: ${problems.map(x => x.text).join('; ')}`
      : null,
  };
}

// Refuse with the verdict. `advice` is what the person in front of the screen
// should do next — it differs by door (re-lock the plan, enter the size, call
// planning), so the caller says it.
export function assertSheetUnits(args = {}, advice = 'Re-lock the plan in Planning before going on.') {
  const v = sheetUnitsVerdict(args);
  if (v.ok) return v;
  throw Object.assign(new Error(`${v.message}. ${advice}`), {
    status: 409,
    body: { code: SHEET_UNITS, sheet_units: { ref: args.ref ?? null, ...v } },
  });
}
