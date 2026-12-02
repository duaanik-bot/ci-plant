// CI-JC-0991, reproduced to the sheet. SW-066 "B.B.C. SUSPENSION 200ML":
// 10,100 cartons at 4 ups + 200 wastage = 2,725 print sheets of 17×19", cut
// from a 20×38" FBB parent that yields 2 → 1,363 parent sheets. Planned on
// 25 Nov 2026 with NO child size on the master, it locked, minted and issued
// 2,725 parent sheets at "1 cut". These pin the rule that now refuses it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sheetUnitsVerdict, assertSheetUnits, cutAreaRatio, missingSizes, AREA_CEILING, SHEET_UNITS,
} from './sheet-units.js';
import { childFit, sizedFit, sheetsRequired, parentSheetsRequired } from './helpers.js';
import { cardUnitMismatch } from '../../client/src/lib/sheetUnits.js';

const PARENT = { sheet_l: 20, sheet_w: 38 };
const SW066 = { code: 'SW-066', ups: 4, child_l: 17, child_w: 19, parent_l: 20, parent_w: 38 };
const SW066_ON_25_NOV = { ...SW066, child_l: null, child_w: null };

test('CI-JC-0991: the correct plan is 2,725 print sheets → 1,363 parent sheets at 2 cuts', () => {
  const sheets = sheetsRequired(SW066, 10100, 200);
  assert.equal(sheets, 2725);
  const fit = childFit(PARENT, SW066);
  assert.equal(fit.count, 2);
  assert.equal(fit.sized, true);
  assert.equal(parentSheetsRequired(sheets, fit.count), 1363);
  assert.equal(sheetUnitsVerdict({ childSheets: 2725, parentSheets: 1363, cpp: 2, liveFit: fit,
    parent: PARENT, child: SW066 }).ok, true);
});

test('CI-JC-0991: the 25 Nov master (no child size) is what produced the 1:1 guess', () => {
  const fit = childFit(PARENT, SW066_ON_25_NOV);
  assert.deepEqual([fit.count, fit.sized], [1, false]);
  assert.equal(parentSheetsRequired(2725, fit.count), 2725, 'the figure stored on order line 1389');
});

test('sizedFit refuses the unsized pair, naming the product and the missing size', () => {
  assert.throws(() => sizedFit(PARENT, SW066_ON_25_NOV, 'SW-066'), e => {
    assert.equal(e.status, 409);
    assert.match(e.message, /^SW-066: cannot lock this plan — the print \(child\) sheet size is not on file/);
    assert.match(e.message, /one parent sheet per print sheet/);
    assert.deepEqual(e.body.missing, ['the print (child) sheet size']);
    return true;
  });
  assert.throws(() => sizedFit({ sheet_l: null, sheet_w: 38 }, SW066, 'SW-066', 'create the job card'),
    /cannot create the job card — the parent sheet size is not on file/);
  assert.throws(() => sizedFit(PARENT, { child_l: 30, child_w: 40 }, 'X'), /cannot yield/);
  assert.equal(sizedFit(PARENT, SW066, 'SW-066').count, 2);
  assert.deepEqual(missingSizes({}, {}), ['the print (child) sheet size', 'the parent sheet size']);
});

test('the card as it went to the floor: 2,725 parents at 1 cut against a board that gives 2', () => {
  const v = sheetUnitsVerdict({ ref: 'CI-JC-0991', childSheets: 2725, parentSheets: 2725, cpp: 1,
    liveFit: childFit(PARENT, SW066), parent: PARENT, child: SW066 });
  assert.equal(v.ok, false);
  assert.deepEqual(v.problems.map(p => p.code), ['cpp_stale', 'area_high']);
  assert.match(v.message, /^UNIT MISMATCH — CI-JC-0991: the figures use 1 cut per parent sheet, but a 20×38" parent cuts 2 print sheets of 17×19"/);
});

test('the stored plan × the live cut: 2,725 parents for 2,725 print sheets at 2 cuts is 1,362 too many', () => {
  const v = sheetUnitsVerdict({ childSheets: 2725, parentSheets: 2725, cpp: 2,
    liveFit: childFit(PARENT, SW066), parent: PARENT, child: SW066 });
  assert.deepEqual(v.problems.map(p => p.code), ['parents_over']);
  assert.equal(v.expected_parents, 1363);
  assert.match(v.message, /2,725 parent sheets × 2 cuts = 5,450 print sheets for a job that needs 2,725 — 1,362 parent sheets too many \(needs 1,363\)/);
});

test('the area cross-check fires on a wrong cut count WITHOUT any childFit — 760 / 323 = 2.35', () => {
  const ratio = cutAreaRatio(PARENT, SW066, 1);
  assert.equal(Math.round(ratio * 100) / 100, 2.35);
  assert.ok(ratio > AREA_CEILING);
  // No liveFit at all — every other figure agrees with the wrong cut.
  const v = sheetUnitsVerdict({ childSheets: 2725, parentSheets: 2725, cpp: 1, parent: PARENT, child: SW066 });
  assert.deepEqual(v.problems.map(p => p.code), ['area_high']);
  assert.match(v.message, /throws away 57% of every sheet/);
  // …and the floor: claiming more print sheets than the parent can hold.
  const low = sheetUnitsVerdict({ childSheets: 2725, parentSheets: 909, cpp: 3, parent: PARENT, child: SW066 });
  assert.deepEqual(low.problems.map(p => p.code), ['area_low']);
  assert.match(low.message, /cannot hold 3 print sheets of 17×19" — its area allows 2 at most/);
});

test('a genuinely wasteful layout passes the area check only when sized geometry agrees with the cut', () => {
  // 15×25" off 20×38": one up, 2.03 by area — real geometry, so let through.
  const child = { child_l: 15, child_w: 25 };
  const fit = childFit(PARENT, child);
  assert.equal(fit.count, 1);
  assert.equal(sheetUnitsVerdict({ childSheets: 100, parentSheets: 100, cpp: 1, liveFit: fit, parent: PARENT, child }).ok, true);
  assert.equal(sheetUnitsVerdict({ childSheets: 100, parentSheets: 100, cpp: 1, parent: PARENT, child }).ok, false,
    'without the fit, the area alone decides');
});

test('short, invalid and unsized are all refusals; allowance admits a recorded over-issue', () => {
  const fit = childFit(PARENT, SW066);
  assert.deepEqual(sheetUnitsVerdict({ childSheets: 2725, parentSheets: 1000, cpp: 2, liveFit: fit }).problems.map(p => p.code), ['parents_short']);
  assert.deepEqual(sheetUnitsVerdict({ childSheets: 2725, parentSheets: 1363, cpp: 0 }).problems.map(p => p.code), ['cpp_invalid']);
  assert.deepEqual(sheetUnitsVerdict({ childSheets: 2725, parentSheets: 2725, cpp: 1,
    liveFit: childFit(PARENT, SW066_ON_25_NOV), parent: PARENT, child: SW066_ON_25_NOV }).problems.map(p => p.code), ['unsized']);
  assert.equal(sheetUnitsVerdict({ childSheets: 2725, parentSheets: 1500, cpp: 2, liveFit: fit, allowance: 200 }).ok, true);
  assert.equal(sheetUnitsVerdict({ childSheets: 2725, parentSheets: null, cpp: 2, liveFit: fit }).ok, true,
    'an absent parent figure is not judged, never read as zero');
});

test('assertSheetUnits throws a structured 409 the client can render', () => {
  assert.throws(() => assertSheetUnits({ ref: 'SW-066', childSheets: 2725, parentSheets: 2725, cpp: 1,
    parent: PARENT, child: SW066 }, 'Re-lock the plan.'), e => {
    assert.equal(e.status, 409);
    assert.equal(e.body.code, SHEET_UNITS);
    assert.equal(e.body.sheet_units.ok, false);
    assert.match(e.message, /Re-lock the plan\.$/);
    return true;
  });
});

// ── The card (client/src/lib/sheetUnits.js) ─────────────────────────────────
const card = over => ({
  jc_number: 'CI-JC-0991', children_per_parent: 1, sheets_issued: 2725, sheets_required: 2725,
  cut_layout: { count: 2, across: 1, down: 2, rotated: false, basis: 'grid' }, board_mix: [], stages: [], ...over,
});

test('the card no longer prints "1:1" beside "No. of Cuts 2" — it raises UNIT MISMATCH', () => {
  const m = cardUnitMismatch(card());
  assert.ok(m);
  assert.match(m.message, /the card says 1 print sheet per parent, but its cutting plan cuts 2/);
});

test('the server verdict wins when present, and a clean card stays clean', () => {
  const m = cardUnitMismatch(card({ children_per_parent: 2, sheets_issued: 1363,
    sheet_units: { ok: false, message: 'UNIT MISMATCH — from the server', problems: [] } }));
  assert.equal(m.source, 'server');
  assert.equal(cardUnitMismatch(card({ children_per_parent: 2, sheets_issued: 1363, sheet_units: { ok: true } })), null);
  assert.equal(cardUnitMismatch(card({ is_assembly: true })), null, 'a pasting card counts cartons');
  assert.equal(cardUnitMismatch(card({ children_per_parent: 2, sheets_issued: 1000, sheet_units: { ok: true } })).source, 'card',
    'too few parents to make the print sheets is caught off the paper alone');
});

// ── The Planning screen stops it before the server has to ─────────────────
// On 25 Nov the engine showed "2,725 child → 2,725 parent" with a live Lock
// button. The screen now names the missing size and keeps Lock / Save off.
test('the Planning engine disables Lock and Save while a sheet size is missing', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../../client/src/pages/Planning.jsx', import.meta.url), 'utf8');
  assert.match(src, /const sizeMissing = calc && !calc\.sized/);
  assert.match(src, /onClick=\{onSave\} disabled=\{!calc \|\| !!sizeMissing\}/);
  assert.equal((src.match(/onClick=\{onLock\} disabled=\{!calc \|\| !mixOk \|\| !!sizeMissing\}/g) || []).length, 2,
    'both Lock buttons — covered and short');
  assert.match(src, /No \$\{sizeMissing\} — enter it in the Cut Plan/);
  assert.match(src, /if \(!ctx \|\| !calc \|\| !calc\.sized\) return null;/, 'no board position / PR off a guessed cut');
});
