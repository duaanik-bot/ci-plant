// The sliding highlight of a tab bar: one element that glides from the old
// active tab to the new one. Pure, so the server tests can pin it.
export const PILL_MS = 250;
export const PILL_EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';

// Where the pill is: the active tab's box, the active key it was placed under,
// and whether it slid there. Not placed (no tab lit, or not measured yet):
export const PILL_UNPLACED = Object.freeze({ box: null, key: undefined, animate: false });

const sameBox = (a, b) => a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;

// The next placement, from the last one, the active tab's box as measured now
// (null when no tab is lit) and the active key of the render that measured.
// Only a change of the active key slides. Any other re-measure (a window
// resize, a badge arriving, a label changing, the fonts) puts the pill in place
// at once, so white text never sits off the pill and the pill never trails its
// tab; after no tab at all it appears in place, never sliding in from the
// rail's corner. A measure that finds nothing new answers the same placement,
// so it re-renders nothing.
export function slidingPillPlace(prev, box, key) {
  const was = prev || PILL_UNPLACED;
  if (!box) return was.box ? PILL_UNPLACED : was;
  if (was.box && sameBox(was.box, box)) return was.key === key ? was : { ...was, key };
  return { box, key, animate: was.box != null && was.key !== key };
}

// box: { left, top, width, height } of the active tab, relative to the rail.
// animate is false for a placement that is not a change of tab (above), so
// the pill appears in place instead of flying in from the corner.
export function slidingPillStyle(box, { animate }) {
  if (!box) return { opacity: 0, transition: 'none' };
  return {
    transform: `translate3d(${box.left}px, ${box.top}px, 0)`,
    width: `${box.width}px`,
    height: `${box.height}px`,
    opacity: 1,
    transition: animate
      ? `transform ${PILL_MS}ms ${PILL_EASE}, width ${PILL_MS}ms ${PILL_EASE}, height ${PILL_MS}ms ${PILL_EASE}`
      : 'none',
  };
}
