// The iPhone Duo's clock column came and went between launches because the page
// SHIPPED `default` and a script swapped it on the Duo: iOS drew its own solid
// column whenever it read the tag first. The markup must ship black-translucent
// and the Duo must never be touched; every other device is switched to default.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const read = p => readFileSync(fileURLToPath(new URL(`../../client/${p}`, import.meta.url)), 'utf8');
const html = read('index.html');
const css = read('src/index.css');

function run([sw, sh], [iw, ih] = [sw, sh], coarse = true) {
  const classes = new Set(), writes = [];
  const meta = { setAttribute: (k, v) => writes.push(v) };
  const ctx = {
    screen: { width: sw, height: sh }, innerWidth: iw, innerHeight: ih,
    matchMedia: () => ({ matches: coarse }), addEventListener() {},
    document: {
      documentElement: { classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) } },
      getElementById: () => meta,
    },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const [, js] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    if (js.includes('ciDuoScreen')) vm.runInContext(js, ctx);
  }
  return { duo: classes.has('ci-duo'), writes };
}

test('the page ships one status-bar tag, and it is black-translucent', () => {
  const tags = html.match(/<meta name="apple-mobile-web-app-status-bar-style"[^>]*>/g);
  assert.equal(tags.length, 1);
  assert.match(tags[0], /content="black-translucent"/);
});

test('on every Duo screen the tag is never touched', () => {
  for (const [s, w] of [
    [[466, 678]], [[466, 678], [382, 678]], [[678, 466]], [[466, 678], [466, 560]],
    [[382, 678]], [[382, 678], [382, 560]], [[669, 951]], [[951, 669]], [[951, 669], [867, 669]], [[626, 890]],
    [[466, 678], [0, 0]],
  ]) assert.deepEqual(run(s, w), { duo: true, writes: [] }, JSON.stringify([s, w]));
});

test('every other device is switched to the default strip, and never marked Duo', () => {
  for (const s of [[375, 667], [375, 812], [390, 844], [393, 852], [402, 874], [430, 932], [440, 956], [412, 915], [744, 1133], [820, 1180], [1024, 1366]]) {
    assert.deepEqual(run(s), { duo: false, writes: ['default'] }, String(s));
    assert.deepEqual(run([s[1], s[0]]), { duo: false, writes: ['default'] }, `${s} sideways`);
  }
  assert.equal(run([1440, 900], undefined, false).duo, false);
});

test('no strip of ours beside the clock, and the page is locked without waiting for the app', () => {
  assert.doesNotMatch(css, /ci-edge-glass/);
  assert.match(css, /html\.ci-duo, html\.ci-duo body \{ overflow: hidden; \}/);
  assert.doesNotMatch(css, /html\.ci-duo:has\(/);
});
