import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PILL_EASE, PILL_MS, PILL_UNPLACED, slidingPillPlace, slidingPillStyle } from '../../client/src/lib/slidingPill.js';

const ui = readFileSync(new URL('../../client/src/components/ui.jsx', import.meta.url), 'utf8');

test('slidingPillStyle: placed under the active tab, moving only after its first placement', () => {
  const box = { left: 120, top: 4, width: 96, height: 32 };
  assert.equal(PILL_MS, 250);
  assert.equal(PILL_EASE, 'cubic-bezier(0.32, 0.72, 0, 1)');
  assert.deepEqual(slidingPillStyle(box, { animate: false }),
    { transform: 'translate3d(120px, 4px, 0)', width: '96px', height: '32px', opacity: 1, transition: 'none' });
  assert.equal(slidingPillStyle(box, { animate: true }).transition,
    `transform ${PILL_MS}ms ${PILL_EASE}, width ${PILL_MS}ms ${PILL_EASE}, height ${PILL_MS}ms ${PILL_EASE}`);
  assert.deepEqual(slidingPillStyle(null, { animate: true }), { opacity: 0, transition: 'none' });
});

// Final review F6 (Minors 2 and 3): the pill slides only when the active tab changed since it was last placed. Any other re-measure
// (a window resize, a badge arriving, a label changing, the fonts) puts it in place at once, so white text never sits off the pill and
// the pill never trails its tab; and after no tab was lit at all, the next placement appears in place instead of sliding in from the
// rail's left edge.
test('slidingPillPlace: a change of the active tab slides; a resize, a badge, a label or a pill that had no tab lights up in place', () => {
  const at = (left, width = 96) => ({ left, top: 4, width, height: 32 });
  assert.deepEqual(PILL_UNPLACED, { box: null, key: undefined, animate: false });
  let p = slidingPillPlace(PILL_UNPLACED, at(10), 'vouchers');
  assert.deepEqual(p, { box: at(10), key: 'vouchers', animate: false }, 'the first placement appears in place');
  p = slidingPillPlace(p, at(120), 'receivables');
  assert.deepEqual([p.box, p.key, p.animate], [at(120), 'receivables', true], 'a new active tab: the pill slides to it');
  const slid = p;
  assert.equal(slidingPillPlace(slid, at(120), 'receivables'), slid, 'nothing new: the same placement, so nothing re-renders');
  p = slidingPillPlace(slid, at(126, 104), 'receivables');
  assert.deepEqual([p.box, p.animate], [at(126, 104), false], 'the same tab re-measured (a badge, a label, a resize): in place at once');
  p = slidingPillPlace(p, null, 'sales-orders');
  assert.equal(p, PILL_UNPLACED, 'no tab lit: the pill goes');
  assert.equal(slidingPillPlace(p, null, 'sales-orders'), PILL_UNPLACED, 'and stays gone, the same object');
  p = slidingPillPlace(p, at(240), 'banking');
  assert.deepEqual([p.box, p.key, p.animate], [at(240), 'banking', false], 'lit again after none: in place, never sliding in from the edge');
  const kept = slidingPillPlace(p, at(240), 'reports');
  assert.deepEqual([kept.box, kept.key, kept.animate], [at(240), 'reports', false], 'a new key on the very same box is remembered, so a later resize does not slide');
  assert.equal(slidingPillPlace(kept, at(250), 'reports').animate, false);
  assert.equal(slidingPillPlace(undefined, at(10), 'x').animate, false, 'no placement yet reads as none');
});

test('useSlidingPill keeps its placement in state, from slidingPillPlace, keyed by the active tab it is given', () => {
  const start = ui.indexOf('export function useSlidingPill(');
  const body = ui.slice(start, ui.indexOf('\nexport function SlidingPill', start));
  assert.match(body, /const \[place, setPlace\] = useState\(PILL_UNPLACED\);/);
  assert.match(body, /setPlace\(p => slidingPillPlace\(p, box, active\)\);/, 'every measure goes through the rule, with the active key of the render that measured');
  assert.match(body, /return \{ activeRef, style: slidingPillStyle\(place\.box, \{ animate: place\.animate \}\) \};/);
  assert.ok(!/placed\.current|useRef\(false\)/.test(body), 'no flag read during render, and none that never resets');
  assert.match(ui, /import \{ PILL_UNPLACED, slidingPillPlace, slidingPillStyle \} from '\.\.\/lib\/slidingPill\.js';/);
});

test('GroupedTabs draws one moving pill in its rail and no longer paints the active button', () => {
  const start = ui.indexOf('export function GroupedTabs(');
  const body = ui.slice(start, ui.indexOf('\nexport function', start + 1));
  assert.match(body, /const pill = useSlidingPill\(railRef, active\);/);
  assert.match(body, /<SlidingPill style=\{pill\.style\} \/>/);
  assert.match(body, /ref=\{railRef\}[^>]*className=\{`relative /, 'the rail is the pill\'s frame');
  assert.ok(!/\? GT_ACTIVE : GT_IDLE/.test(body), 'the active button is not painted itself');
  assert.match(body, /maskImage: EDGE_FADE\(edge\)/, 'the edge fade stays');
  assert.match(body, /rail\.scrollLeft \+= p\.left - r\.left - \(r\.width - p\.width\) \/ 2;/, 'the scroll-into-view nudge stays');
  assert.match(ui, /export function useSlidingPill\(railRef, active, extra = ''\)/);
  assert.match(ui, /export function SlidingPill\(\{ style \}\)/);
  assert.match(ui, /export const GT_IDLE =/);
});

test('the pill re-measures when a tab changes size inside a rail whose own box does not change', () => {
  const start = ui.indexOf('export function useSlidingPill(');
  const body = ui.slice(start, ui.indexOf('\nexport function SlidingPill', start));
  assert.match(body, /railRef\.current\.querySelectorAll\('button'\)/, 'the rail\'s tabs are observed, not only the rail');
  assert.match(body, /ro\.observe\(b\)/);
  assert.match(body, /ro\.unobserve\(b\)/, 'tabs that left are let go');
  // the measuring layout effect runs after every render; the equality bailout keeps it cheap
  assert.ok(!/\[active, extra, version\]/.test(body), 'measure is not gated on a dep list that misses badge-driven resizes');
});
