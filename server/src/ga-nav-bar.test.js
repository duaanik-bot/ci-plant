import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { GA_NAV, GA_NAV_MAIN, GA_NAV_MORE, gaNavKey, gaNavMoreLabel, gaNavPath, gaNavSplit, gaRouteOf } from '../../client/src/lib/general-accounting/nav.js';

const client = rel => readFileSync(new URL(`../../client/src/${rel}`, import.meta.url), 'utf8');
const noComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

test('the slim row: seven tabs, then More with the other eight, every one a route of the shell', () => {
  assert.deepEqual(GA_NAV_MAIN.map(i => i.label), ['Gateway', 'Overview', 'Vouchers', 'Receivables', 'Payables', 'Banking', 'Reports']);
  assert.deepEqual(GA_NAV_MORE.map(i => i.label), ['Compliance', 'Assets', 'Planning', 'Inbox', 'Integrations', 'Migration', 'My work', 'Setup']);
  assert.deepEqual(GA_NAV.map(i => i.key), [...GA_NAV_MAIN, ...GA_NAV_MORE].map(i => i.key));
  for (const item of GA_NAV) assert.ok(gaRouteOf(gaNavPath(item.key)), item.label);
  assert.equal(gaNavKey('/general-accounting/compliance/gst'), 'compliance');
});

const KEYS = GA_NAV_MAIN.map(i => i.key);
const WIDTHS = { gateway: 100, overview: 100, vouchers: 100, receivables: 110, payables: 100, banking: 100, reports: 100 };

test('gaNavSplit: the tabs that fit stay on the row, in order, with room kept for More', () => {
  assert.deepEqual(gaNavSplit({ keys: KEYS, widths: WIDTHS, railWidth: 900, moreWidth: 90, gap: 4 }), { shown: KEYS, overflow: [] });
  assert.deepEqual(gaNavSplit({ keys: KEYS, widths: WIDTHS, railWidth: 700, moreWidth: 90, gap: 4 }),
    { shown: KEYS.slice(0, 5), overflow: ['banking', 'reports'] });
  assert.deepEqual(gaNavSplit({ keys: KEYS, widths: { ...WIDTHS, reports: 10 }, railWidth: 700, moreWidth: 90, gap: 4 }),
    { shown: KEYS.slice(0, 5), overflow: ['banking', 'reports'] }, 'order is kept: a later narrow tab never jumps the queue');
  assert.deepEqual(gaNavSplit({ keys: KEYS, widths: WIDTHS, railWidth: 150, moreWidth: 90, gap: 4 }), { shown: [], overflow: KEYS });
});

test('gaNavSplit: a rail not laid out yet (width 0) keeps every tab on the row', () => {
  assert.deepEqual(gaNavSplit({ keys: KEYS, widths: WIDTHS, railWidth: 0, moreWidth: 90, gap: 4 }), { shown: KEYS, overflow: [] });
});

test('gaNavMoreLabel: More, or the name of the page on show when it lives in More', () => {
  assert.equal(gaNavMoreLabel('vouchers', []), 'More');
  assert.equal(gaNavMoreLabel(null, []), 'More');
  assert.equal(gaNavMoreLabel('compliance', []), 'Compliance');
  assert.equal(gaNavMoreLabel('my-work', []), 'My work');
  assert.equal(gaNavMoreLabel('banking', ['banking', 'reports']), 'Banking');
  assert.equal(gaNavMoreLabel('vouchers', ['banking', 'reports']), 'More');
});

test('GaNav: one slim row of seven, More with the rest, the shared sliding pill, hidden on paper', () => {
  const nav = noComments(client('components/general-accounting/GaNav.jsx'));
  for (const name of ['GA_NAV_MAIN', 'GA_NAV_MORE', 'gaNavSplit(', 'gaNavMoreLabel(', 'useSlidingPill(', '<SlidingPill ']) assert.ok(nav.includes(name), name);
  assert.match(nav, /<nav aria-label="General Accounting" className="no-print/);
  assert.match(nav, /aria-haspopup="menu"/);
  assert.match(nav, /role="menu"/);
  assert.match(nav, /data-ci-overlay/);
  assert.match(nav, /export default function GaNav\(\{ path \}\)/);
  assert.match(nav, /if \(to && to !== current\) navigate\(to\);/, 'a press on the page on show goes nowhere');
  assert.ok(!/GroupedTabs|GA_NAV_GROUPS/.test(nav));
});

test('the bar is drawn on every screen, the Gateway included', async () => {
  const shell = noComments(client('pages/general-accounting/GeneralAccounting.jsx'));
  assert.ok(!/onGateway/.test(shell), 'no screen goes without the bar');
  const nav = await import('../../client/src/lib/general-accounting/nav.js');
  assert.equal(nav.GA_NAV_GROUPS, undefined, 'the captioned groups are gone');
});

test('GaNav: Tab and Shift+Tab close the open menu, so its keys never run over the screen behind it', () => {
  const nav = noComments(client('components/general-accounting/GaNav.jsx'));
  assert.match(nav, /\{ key: 'Tab', label: [^}]*run: \(\) => closeMenu\(true\) \}/);
  assert.match(nav, /\{ key: 'Shift\+Tab', label: [^}]*run: \(\) => closeMenu\(true\) \}/);
});

test('GaNav: a pick returns focus to More BEFORE it navigates, so the next screen\'s own first-field focus lands last', () => {
  const nav = noComments(client('components/general-accounting/GaNav.jsx'));
  const pick = /const pick = key => \{([^}]*)\};/.exec(nav);
  assert.ok(pick, 'pick is there');
  assert.ok(pick[1].indexOf('closeMenu(true)') >= 0 && pick[1].indexOf('go(key)') > pick[1].indexOf('closeMenu(true)'), pick[1]);
});
