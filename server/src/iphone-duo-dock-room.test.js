// On the iPhone Duo the page is locked (html, body, #root at 100% height, overflow
// hidden) and .ci-app-scroller scrolls. The selection dock's tail room used to go on
// <body>: under border-box that shrank #root, which clipped the column and the dock
// inside it — tick a row on the Enquiry desk and Send quotation vanished with the
// lower third of the screen. The room must go on whatever actually scrolls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = p => readFileSync(fileURLToPath(new URL(`../../client/${p}`, import.meta.url)), 'utf8');
const ui = read('src/components/ui.jsx');
const css = read('src/index.css');

const hook = ui.slice(ui.indexOf('export function useDockTailRoom'), ui.indexOf('export function SelectionDock'));

test('the Duo locks the page and scrolls the app column', () => {
  assert.match(css, /html\.ci-duo, html\.ci-duo body \{ overflow: hidden; \}/);
  assert.match(css, /html\.ci-duo \.ci-app-scroller \{[^}]*overflow-y: auto;/);
});

test('dock tail room never pads <body> directly', () => {
  assert.ok(hook.length > 200, 'useDockTailRoom not found — the anchor moved');
  assert.doesNotMatch(hook, /document\.body\.style\.paddingBottom/);
  assert.match(hook, /dockTailTarget\(el\)/);
});

test('the tail target is the nearest scrolling ancestor, body only as a fallback', () => {
  const fn = ui.slice(ui.indexOf('export function dockTailTarget'), ui.indexOf('export function useDockTailRoom'));
  assert.match(fn, /overflowY/);
  assert.match(fn, /'auto'/);
  assert.match(fn, /return document\.body;/);
});
