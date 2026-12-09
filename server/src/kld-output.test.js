import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kldOutput, kldOutputSvg, kldBlank } from '../../client/src/lib/kld.js';
import { layoutBlocks } from '../../client/src/lib/sizing.js';

// The whole output (owner, 9 Dec 2026: "if we are finalising one size 15 into 25 six-ups, we should be able to create the
// whole output layout"): every up's own die lines on the print sheet, where the layout sketch puts it. Invented sizes.
const base = { tube: 60, face: 40, w: 30 };
const kldOf = (construction, across_on, m, n, settings = {}) => ({ construction, ...base, rev: 1,
  layout: { sheet_short: 15, sheet_long: 25, ups: m * n, m, n, across_on, settings } });
const ptsOf = path => [...path.matchAll(/(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/g)].map(m => [+m[1], +m[2]]);
const box = paths => {
  const p = paths.flatMap(ptsOf);
  return { x0: Math.min(...p.map(q => q[0])), x1: Math.max(...p.map(q => q[0])), y0: Math.min(...p.map(q => q[1])), y1: Math.max(...p.map(q => q[1])) };
};

for (const [c, on, m, n] of [['RTE', 'long', 3, 2], ['RTE', 'short', 2, 3], ['LOCK', 'long', 3, 2], ['LOCK', 'short', 2, 3]]) {
  test(`${c} across the ${on} side: ${m * n} ups, each the blank's size, inside the sheet, none overlapping another's body`, () => {
    const settings = { gripper: 10, edge: 5, gap: 3 };
    const o = kldOutput(kldOf(c, on, m, n, settings));
    assert.equal(o.count, m * n);
    assert.deepEqual(o.ups.map(u => u.no).sort((a, b) => a - b), Array.from({ length: m * n }, (_, i) => i + 1));
    const blank = kldBlank({ construction: c, ...base });
    for (const u of o.ups) {
      const b = box(u.cut);
      const [bw, bh] = [b.x1 - b.x0, b.y1 - b.y0].map(x => Math.round(x * 10) / 10);
      const want = on === 'long' ? [blank.width, blank.height] : [blank.height, blank.width];
      assert.deepEqual([bw, bh], want.map(x => Math.round(x * 10) / 10), `up ${u.no} keeps the blank's size`);
      assert.ok(b.x0 >= 5 - 0.01 && b.y0 >= 10 - 0.01 && b.x1 <= o.sheet.w && b.y1 <= o.sheet.h, `up ${u.no} sits on the sheet past the gripper and edge`);
    }
    // each up's glue panel lands exactly where the layout sketch has its glue (the sketch turned over along the long side)
    const glues = layoutBlocks(null, { construction: c, ...base }, { acrossOn: on, m, n, settings }).filter(b => b.kind === 'glue');
    const across = 2 * base.face + 2 * base.w + blank.glueWidth, mirrorX = 2 * 5 + m * across + (m - 1) * 3;
    const key = b => `${Math.round(b.x0)}|${Math.round(b.y0)}|${Math.round(b.x1)}|${Math.round(b.y1)}`;
    const want = glues.map(g => (on === 'long' ? { x0: mirrorX - g.x - g.w, x1: mirrorX - g.x, y0: g.y, y1: g.y + g.h } : { x0: g.x, x1: g.x + g.w, y0: g.y, y1: g.y + g.h }));
    assert.deepEqual(o.ups.map(u => key(box([u.glue]))).sort(), want.map(key).sort());
    assert.ok(kldOutputSvg(o, { title: 'T' }).startsWith('<svg'), 'draws');
  });
}

test('no layout, no whole output', () => {
  assert.equal(kldOutput({ construction: 'RTE', ...base, layout: null }), null);
  assert.equal(kldOutputSvg(null), '');
});
