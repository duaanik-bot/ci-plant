import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { categoryOf } from './notify-categories.js';
import { MINTING_POSTS } from '../../client/src/lib/writeOnce.js';
import { MODULES, canAccess, firstAllowedPath, moduleForPath } from '../../client/src/modules.js';
import { GA_ROLES as clientRoles, gaCan as clientCan } from '../../client/src/lib/general-accounting/caps.js';
import { GA_ROLES as serverRoles, gaCan as serverCan } from './ga-rules.js';
import { GA_ALL_TABLES, GA_EXT_TABLES, GA_SLICE_TABLES, GA_TABLES, GA_UNANNOUNCED_TABLES } from '../../client/src/lib/general-accounting/tables.js';
import { gaBookAfterReload, gaBookOf, gaPickBook } from '../../client/src/lib/general-accounting/book.js';
import { GA_PAGES, GA_ROUTES } from '../../client/src/lib/general-accounting/nav.js';
const src = f => readFileSync(new URL(f, import.meta.url), 'utf8');

test('the general_accounting router is mounted behind requireAuth and moduleGate', () => {
  const app = src('./app.js');
  assert.match(app, /import general_accounting from '\.\/routes\/general-accounting\.js';/);
  const mount = app.indexOf("app.use('/api', general_accounting);");
  assert.ok(mount > app.indexOf("app.use('/api', moduleGate);"), 'mounted after moduleGate');
  assert.ok(mount < app.indexOf('// Central error handler'), 'mounted before the error handler');
});

// indexOf answers -1 for a line that has gone, and "mount > -1" then passes for the wrong reason. A line
// commented out is still found by the text pin above, so this reads app.js without its comments.
test('the mount pin above is not vacuous: every line it searches for is live code, in this order', () => {
  const live = src('./app.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
  const lines = ["app.use('/api', requireAuth);", "app.use('/api', moduleGate);", "app.use('/api', general_accounting);", 'app.use((err, _req, res, _next) => {'];
  const at = lines.map(line => { assert.ok(live.includes(line), `${line} is not live code in app.js: re-read the pin above`); return live.indexOf(line); });
  assert.deepEqual(at, [...at].sort((a, b) => a - b));
  assert.match(live, /import general_accounting from '\.\/routes\/general-accounting\.js';/);
});

// The text pins say what app.js is written like; this says what Express was actually handed.
test('in the app\'s middleware stack the general_accounting router sits after moduleGate and before the central error handler', async () => {
  const { default: app } = await import('./app.js');
  const stack = app._router.stack;
  const gate = stack.findIndex(layer => layer.handle.name === 'moduleGate');
  const general_accounting = stack.findIndex(layer => layer.name === 'router' && layer.handle.stack.some(l => l.route?.path === '/general-accounting/me'));
  const handler = stack.findIndex(layer => layer.handle.length === 4);
  assert.ok(gate >= 0, 'moduleGate is in the stack');
  assert.ok(general_accounting > gate, 'the general_accounting router comes after moduleGate');
  assert.ok(handler > general_accounting, 'the error handler comes after the general_accounting router');
});

// The route rule (spec §9.3). A refusal the database makes has to come out as a General Accounting refusal with its code,
// whichever handler it happens in; next(e) would turn it into a bare 500 and lose the code.
test('every general_accounting route ends  catch (e) { next(gaMapDbError(e)); }', () => {
  const routes = src('./routes/general-accounting.js');
  const blocks = routes.split(/^(?=r\.(?:get|post|put|patch|delete)\()/m).filter(block => block.startsWith('r.'));
  assert.ok(blocks.length >= 5, `non-vacuous: only ${blocks.length} routes found`);
  for (const block of blocks) {
    const route = block.split('\n')[0];
    assert.match(block, /\} catch \(e\) \{ next\(gaMapDbError\(e\)\); \}/, `${route}: its catch must be  catch (e) { next(gaMapDbError(e)); }`);
    assert.doesNotMatch(block, /next\(e\)/, `${route}: hands a raw error on`);
  }
});

// Ruling R39: the ledgers read says is_bank_cash and is_party from the ONE group-kinds helper that the voucher drafts and the Tally
// import already use (gaGroupKinds and gaIsPartyLedger, ga-vouchers.js), and has no SQL of its own for either. A third
// definition is how the entry form and the posting come to disagree about where the bill fields go.
test('the ledgers read takes is_bank_cash and is_party from the one group-kinds helper, with no recursion of its own', () => {
  const routes = src('./routes/general-accounting.js');
  const block = routes.slice(routes.indexOf("r.get('/general-accounting/books/:bookId/ledgers'"), routes.indexOf("r.get('/general-accounting/books/:bookId/years'"));
  assert.ok(block.length > 400, 'non-vacuous: the route was found');
  assert.match(block, /gaGroupKinds\(q, bookId\)/);
  assert.match(block, /is_bank_cash: kinds\.get\(l\.group_id\)\?\.is_bank_cash === true/);
  assert.match(block, /is_party: gaIsPartyLedger\(l, kinds\)/);
  assert.doesNotMatch(block, /WITH RECURSIVE/i, 'a recursive walk of the groups is gaGroupKinds\' job');
  assert.doesNotMatch(block, /GA_BANK_CASH_GROUPS|GA_PARTY_GROUPS/, 'the group names are gaGroupKinds\' business');
});

// Fix round, M5 (ruling R23): the groups read says the same two things of a GROUP, from the same helper, so a screen never has to work out
// what a party group is from names of its own. The Opening Match step used to (a client walk over "Sundry Debtors"/"Sundry Creditors").
test('the groups read takes is_bank_cash and is_party from the same group-kinds helper, with no recursion of its own', () => {
  const routes = src('./routes/general-accounting.js');
  const block = routes.slice(routes.indexOf("r.get('/general-accounting/books/:bookId/groups'"), routes.indexOf("// The book's ledgers, switched-off ones only"));
  assert.ok(block.length > 400, 'non-vacuous: the route was found');
  assert.match(block, /gaGroupKinds\(q, bookId\)/);
  assert.match(block, /is_bank_cash: kinds\.get\(g\.id\)\?\.is_bank_cash === true/);
  assert.match(block, /is_party: kinds\.get\(g\.id\)\?\.is_party === true/);
  assert.doesNotMatch(block, /WITH RECURSIVE/i, 'a recursive walk of the groups is gaGroupKinds\' job');
  assert.doesNotMatch(block, /GA_BANK_CASH_GROUPS|GA_PARTY_GROUPS/, 'the group names are gaGroupKinds\' business');
});

// The bells General Accounting rings (spec §12, item 7; design 2026-11-20 §8.7): an entry waiting for an Approver, the Approver's
// answer going back to its maker, and a task given to someone (the collaboration slice, ga-collab.js). A kind no category claims
// files under 'other', a tab nobody reads; every kind the module's code rings is read off the source, so a new one cannot land
// unfiled.
test('the General Accounting bells file under Approvals and Decisions', () => {
  assert.equal(categoryOf('ga_approval'), 'approvals');
  assert.equal(categoryOf('ga_decision'), 'decisions');
  assert.equal(categoryOf('ga_task'), 'approvals', 'a task waits on its person, as an approval does');
  const dir = new URL('./', import.meta.url);
  const rung = new Set(readdirSync(dir).filter(f => /^ga-[a-z0-9-]+\.js$/.test(f) && !f.endsWith('.test.js'))
    .flatMap(f => [...readFileSync(new URL(f, dir), 'utf8').matchAll(/kind: '(ga_[a-z_]+)'/g)].map(m => m[1])));
  assert.ok(rung.has('ga_task') && rung.has('ga_approval'), `non-vacuous: ${[...rung].join(', ')}`);
  for (const kind of rung) assert.notEqual(categoryOf(kind), 'other', `${kind} is filed`);
});

// Submit and approve mint a voucher number (spec §7.4, §12 item 6), so a double-click on either is joined to the
// request already on the wire. Reject mints nothing and is never joined.
test('submit and approve are minting POSTs the client joins on a double-click; reject is not', () => {
  assert.ok(MINTING_POSTS.includes('/general-accounting/vouchers/:id/submit'), 'submit');
  assert.ok(MINTING_POSTS.includes('/general-accounting/vouchers/:id/approve'), 'approve');
  assert.ok(!MINTING_POSTS.includes('/general-accounting/vouchers/:id/reject'), 'reject mints nothing');
});

// Reverse mints too: the reversal takes its number when it posts (spec §7.5, §9.1), so a double-click on Reverse is joined
// to the request already on the wire, as submit and approve are.
test('reverse is a minting POST the client joins on a double-click', () => {
  assert.ok(MINTING_POSTS.includes('/general-accounting/vouchers/:id/reverse'));
});

// Building the Opening voucher submits it, and a submit can post and mint (spec §9.1, §11.2), so a double-click on Build is
// joined to the request already on the wire. An upload and a confirmation mint nothing, so nothing else of the import is.
test('build-opening is the one import route the client joins on a double-click', () => {
  assert.deepEqual(MINTING_POSTS.filter(path => path.startsWith('/general-accounting/imports')), ['/general-accounting/imports/:id/build-opening']);
});

// ── The client shell: the module, its route, the sidebar group, the book switch (spec §10, §12 items 1-3) ──────────
// Finance must stay immediately before Fluence (finance-wiring.test.js), so General Accounting goes just before Finance.
test('General Accounting sits immediately before Finance in MODULES', () => {
  const i = MODULES.findIndex(m => m.key === 'general_accounting');
  assert.deepEqual(MODULES[i], { key: 'general_accounting', label: 'General Accounting', path: '/general-accounting' });
  assert.equal(MODULES[i + 1].key, 'finance');
});

// The sidebar group is the module's four doors (design 2026-11-20 §8.0 item 9): the Overview at the module's own path (end: true,
// so it is lit there only), then Vouchers, Reports and Setup; every other page is on the module's own bar (GaNav).
test('the /general-accounting/* route is lazy and the sidebar group sits between Supply and Admin', () => {
  const app = src('../../client/src/App.jsx');
  assert.match(app, /const GeneralAccounting = lazy\(\(\) => import\('\.\/pages\/general-accounting\/GeneralAccounting\.jsx'\)\);/);
  assert.match(app, /<Route path="\/general-accounting\/\*" element={<GeneralAccounting \/>} \/>/);
  const nav = src('../../client/src/components/AppLayout.jsx');
  const [s, f, a] = ["group: 'Supply'", "group: 'General Accounting'", "group: 'Admin'"].map(g => nav.indexOf(g));
  assert.ok(s < f && f < a, 'Supply < General Accounting < Admin');
  const group = nav.slice(f, a);
  const items = ["label: 'GA Gateway', to: '/general-accounting', end: true", "label: 'GA Overview', to: '/general-accounting/overview'",
    "label: 'GA Vouchers', to: '/general-accounting/vouchers'",
    "label: 'GA Reports', to: '/general-accounting/reports'", "label: 'GA Setup', to: '/general-accounting/setup'"];
  const at = items.map(t => { assert.ok(group.includes(t), t); return group.indexOf(t); });
  assert.deepEqual(at, [...at].sort((x, y) => x - y), 'in this order');
  assert.equal((nav.match(/module: 'general_accounting'/g) || []).length, 5);
});

test('one capability table for screens and server', () => {
  assert.equal(clientCan, serverCan);
  assert.equal(GA_TABLES.length, 13);
  assert.equal(GA_EXT_TABLES.length, 29);
});

// ── Beyond the brief's pins ───────────────────────────────────────────────────────────────────────────────────────

// The roles are one list too. And caps.js has to load in the browser as written and in node as written, so it takes
// no imports: money.js and fy.js say the same of themselves. (`import:` is a capability, the key of a table row, not
// a statement: the pattern lets a key through.)
test('GA_ROLES is one list for screens and server, and caps.js imports nothing', () => {
  assert.equal(clientRoles, serverRoles);
  const caps = src('../../client/src/lib/general-accounting/caps.js');
  assert.match(caps, /^\s*import: \[/m, 'non-vacuous: the capability named import is there, and is not taken for a statement');
  assert.doesNotMatch(caps, /^\s*import\b(?!\s*:)/m);
});

// useRealtimeRefresh(load, GA_TABLES) is the only thing that tells a General Accounting screen another login changed a table.
// A table missing from the list is a screen that goes stale without a sound.
test('GA_TABLES is exactly the tables the General Accounting migration creates', () => {
  const dir = new URL('../../supabase/migrations/', import.meta.url);
  const files = readdirSync(dir).filter(f => f.endsWith('_general_accounting_core.sql'));
  assert.equal(files.length, 1, 'one General Accounting migration');
  const created = [...readFileSync(new URL(files[0], dir), 'utf8').matchAll(/CREATE TABLE IF NOT EXISTS (ga_\w+) \(/g)].map(m => m[1]);
  assert.equal(created.length, 13, 'non-vacuous: the migration creates the thirteen');
  assert.deepEqual([...GA_TABLES].sort(), [...created].sort());
  assert.equal(new Set(GA_TABLES).size, GA_TABLES.length, 'no table twice');
});

// The same for the Foundation's migration (design 2026-11-20 §6.2): GA_EXT_TABLES is exactly what it creates, and no table is in
// both lists.
test('GA_EXT_TABLES is exactly the tables the General Accounting extensions migration creates', () => {
  const dir = new URL('../../supabase/migrations/', import.meta.url);
  const files = readdirSync(dir).filter(f => f.endsWith('_ga_extensions.sql'));
  assert.equal(files.length, 1, 'one extensions migration');
  const created = [...readFileSync(new URL(files[0], dir), 'utf8').matchAll(/CREATE TABLE IF NOT EXISTS (ga_\w+) \(/g)].map(m => m[1]);
  assert.equal(created.length, 29, 'non-vacuous: the migration creates the twenty-nine of design §6.2');
  assert.deepEqual([...GA_EXT_TABLES].sort(), [...created].sort());
  assert.equal(new Set(GA_EXT_TABLES).size, GA_EXT_TABLES.length, 'no table twice');
  assert.deepEqual(GA_EXT_TABLES.filter(t => GA_TABLES.includes(t)), [], 'and none of the core\'s');
});

// And the slices' (design 2026-11-20 §9): GA_SLICE_TABLES is exactly what the slice migrations create, in the order db.js replays them,
// and each of those tables is in its own migration's realtime block and has row-level security on, so a screen listening to the list
// hears every one. GA_ALL_TABLES is the three lists, each table once. The one named exception is GA_UNANNOUNCED_TABLES: GSTN's HSN/SAC
// list (ga_hsn_directory, design 2026-11-21 §D), whose apply writes some 22,000 rows in one transaction — its loads table, which every
// apply changes, carries the ping and is what announces a new list.
test('GA_SLICE_TABLES is exactly the tables the slice migrations create, each with its realtime triggers (one named exception) and RLS', () => {
  const dir = new URL('../../supabase/migrations/', import.meta.url);
  const db = src('./db.js');
  const replayed = [...db.matchAll(/gaMigrationSql\('(202611\d+_ga_[a-z_]+\.sql)'\)/g)].map(m => m[1]).filter(f => f !== '20261120130000_ga_extensions.sql');
  assert.equal(replayed.length, 14, 'non-vacuous: db.js replays the ten slice migrations, the GST portal link\'s, the HSN/SAC directory\'s, own invoicing\'s and the Tally items import\'s');
  assert.deepEqual([...GA_UNANNOUNCED_TABLES], ['ga_hsn_directory'], 'the exception is named, and it is one table');
  const files = readdirSync(dir).filter(f => /^202611\d+_ga_[a-z_]+\.sql$/.test(f) && f !== '20261120130000_ga_extensions.sql').sort();
  assert.deepEqual(replayed, files, 'every slice migration on disk is replayed, in the order its name sorts');
  const created = [];
  for (const file of replayed) {
    const sql = readFileSync(new URL(file, dir), 'utf8');
    const mine = [...sql.matchAll(/create table if not exists (?:public\.)?(ga_\w+) \(/gi)].map(m => m[1]);
    if (mine.length) {
      const block = /foreach target_table in array array\[([^\]]*)\] loop/.exec(sql);
      assert.ok(block, `${file} has the guarded realtime block`);
      const pinged = [...block[1].matchAll(/'(ga_\w+)'/g)].map(m => m[1]);
      const announced = mine.filter(t => !GA_UNANNOUNCED_TABLES.includes(t));
      assert.deepEqual([...pinged].sort(), [...announced].sort(), `${file}: every table it makes, and only those, carries the realtime triggers, but the named exception`);
      for (const t of mine) assert.match(sql, new RegExp(`alter table (?:public\\.)?${t} enable row level security`, 'i'), `${file}: ${t} has RLS on`);
    }
    created.push(...mine);
  }
  assert.equal(created.length, 53, 'non-vacuous: the slices make thirty-six tables, the GST portal link four, the HSN/SAC directory two, own invoicing nine and the Tally items import two');
  assert.deepEqual([...GA_SLICE_TABLES], created, 'the list is the migrations\', in replay order');
  assert.ok(GA_UNANNOUNCED_TABLES.every(t => created.includes(t)), 'the exception is a table a slice migration makes');
  assert.equal(new Set(GA_SLICE_TABLES).size, GA_SLICE_TABLES.length, 'no table twice');
  assert.deepEqual(GA_SLICE_TABLES.filter(t => GA_TABLES.includes(t) || GA_EXT_TABLES.includes(t)), [], 'and none of the core\'s or the Foundation\'s');
  assert.deepEqual([...GA_ALL_TABLES], [...GA_TABLES, ...GA_EXT_TABLES, ...GA_SLICE_TABLES]);
  assert.equal(new Set(GA_ALL_TABLES).size, 13 + 29 + 53);
});

// RequireAuth reads moduleForPath, so this is what bounces a login with no General Accounting tick off every General Accounting URL.
test('General Accounting opens at /general-accounting and everything under it, for a login given it and for no one else', () => {
  for (const path of ['/general-accounting', '/general-accounting/reports', '/general-accounting/setup/access', '/general-accounting/vouchers/12/print']) {
    assert.equal(moduleForPath(path), 'general_accounting', path);
  }
  assert.equal(moduleForPath('/financial'), null, 'a path that only starts with the same letters is not the module');
  assert.ok(canAccess({ role: 'viewer', modules: ['general_accounting'] }, 'general_accounting'));
  assert.equal(firstAllowedPath({ role: 'viewer', modules: ['general_accounting'] }), '/general-accounting');
  assert.ok(!canAccess({ role: 'viewer', modules: ['orders'] }, 'general_accounting'));
  // customer-login.test.js loops every module but Fluence's; this one names General Accounting
  assert.ok(!canAccess({ role: 'planner', modules: ['fluence'] }, 'general_accounting'), 'a customer login never reaches the books');
});

test('the tablet rail tells the General Accounting items from Reports, and every General Accounting link has a route in the shell', () => {
  const nav = src('../../client/src/components/AppLayout.jsx');
  assert.match(nav, /'\/general-accounting': 'GA Home'/);
  assert.match(nav, /'\/general-accounting\/overview': 'GA Dash'/);
  assert.match(nav, /'\/general-accounting\/vouchers': 'GA Vchrs'/);
  assert.match(nav, /'\/general-accounting\/reports': 'GA Rpts'/);
  assert.match(nav, /'\/general-accounting\/setup': 'GA Setup'/);
  // The shell draws one route per entry of the route contract (nav.js GA_ROUTES, master design 2026-11-20 §6, S9): every sidebar link is one.
  const shell = src('../../client/src/pages/general-accounting/GeneralAccounting.jsx');
  assert.match(shell, /\{GA_ROUTES\.map\(route => \(route\.path === ''/);
  for (const path of ['', 'vouchers', 'reports/*', 'setup/*', 'vouchers/:id/print']) assert.ok(GA_ROUTES.some(r => r.path === path), path || 'index');
});

// lazy() resolves to a module's default export: a page that only has a named one loads as undefined and blanks the route. The shell finds
// the contract's pages through import.meta.glob (S9), so a page another slice has not landed yet is "Coming in this build" rather than a
// broken build: the glob names exactly the contract's pages, every page the contract needs today is there, and every one there has a
// default export.
test('every page the General Accounting shell loads exists and is a default export', () => {
  const shell = src('../../client/src/pages/general-accounting/GeneralAccounting.jsx');
  const glob = /import\.meta\.glob\('\.\/\{([A-Za-z,]+)\}\.jsx'\)/.exec(shell);
  assert.ok(glob, 'the shell finds its pages with one import.meta.glob');
  assert.deepEqual(glob[1].split(',').sort(), [...GA_PAGES].sort(), 'the glob names exactly the pages of the route contract');
  for (const route of GA_ROUTES.filter(r => r.page)) {
    const file = new URL(`../../client/src/pages/general-accounting/${route.page}.jsx`, import.meta.url);
    if (!existsSync(file)) { assert.ok(!route.required, `${route.page}.jsx is required`); continue; }
    assert.match(readFileSync(file, 'utf8'), /^export default\b/m, route.page);
  }
  // Its loader is named once (final review F7): the route draws it through gaLazy, the module open loads it ahead, raw.
  assert.match(shell, /const loadVoucherEntry = \(\) => import\('\.\.\/\.\.\/components\/general-accounting\/shell\/VoucherEntry\.jsx'\);\s*const VoucherEntry = gaLazy\(loadVoucherEntry\);/);
  assert.match(src('../../client/src/components/general-accounting/shell/VoucherEntry.jsx'), /^export default\b/m);
});

test('the General Accounting shell asks who the login is once per load, remembers the book through safeStorage, and says one sentence for no grant', () => {
  const shell = src('../../client/src/pages/general-accounting/GeneralAccounting.jsx');
  assert.equal((shell.match(/api\.get\('\/general-accounting\/me'\)/g) || []).length, 1);
  assert.match(shell, /import \{ storage \} from '\.\.\/\.\.\/lib\/safeStorage\.js';/);
  assert.match(shell, /storage\.getItem\('ga_book'\)/);
  assert.match(shell, /storage\.setItem\('ga_book', /);
  const sentence = "General Accounting isn't switched on for this login — ask the MD.";
  assert.ok(shell.includes(sentence));
  assert.ok(shell.indexOf(sentence) < shell.indexOf('<BookSwitch'), 'the no-grant page returns before anything else is drawn');
  // every page gets the same five things (one object for every route of the contract), and the book switch is not drawn for a login that
  // holds one book
  assert.ok(GA_ROUTES.length >= 15, 'non-vacuous: the routes of the contract');
  assert.equal((shell.match(/const props = \{ me, book, can, setBook, reloadMe \};/g) || []).length, 1);
  assert.equal((shell.match(/element=\{screenOf\(route, props\)\}/g) || []).length, 2, 'the index route and every other one');
  assert.match(shell, /me\.books\.length > 1/);
});

// A bell link names a voucher and no book (ga-vouchers.js), so the Vouchers page opens a voucher in the voucher's own
// book by asking the shell to switch. The shell takes only a book this login holds, remembers it, and the book switch goes
// through the same door.
test('setBook: only a book the login holds, remembered under ga_book, and the book switch uses it', () => {
  const shell = src('../../client/src/pages/general-accounting/GeneralAccounting.jsx');
  const start = shell.indexOf('const setBook = useCallback(');
  assert.ok(start >= 0, 'non-vacuous: setBook is where this pin looks for it');
  const body = shell.slice(start, shell.indexOf('[me]);', start));
  assert.match(body, /gaBookOf\(me\?\.books, id\)/, 'the book must be one of this login\'s own');
  assert.match(body, /if \(!next\) return false;/, 'and anything else changes nothing');
  assert.match(body, /setRemembered\(String\(next\.id\)\);/, 'the shell moves to it at once, not on the next load');
  assert.match(body, /storage\.setItem\('ga_book', String\(next\.id\)\)/);
  assert.match(shell, /<BookSwitch [^>]*onChange=\{setBook\}/);
  // the pages are drawn afresh on the new book, so nothing one book showed sits on screen under the other's name (the key is on the
  // screen stack, which draws every screen it keeps alive)
  assert.match(shell, /<GaScreens key=\{book\.id\}/);
});

// A dropped connection gives no toast (api.js toasts only HTTP answers), so a failed /general-accounting/me cannot be left as a
// "Loading…" that never ends: one short line and a Retry. It never says "not switched on": that is for an answer with no books.
test('a /general-accounting/me that fails says one short line and offers Retry that asks again', () => {
  const shell = src('../../client/src/pages/general-accounting/GeneralAccounting.jsx');
  assert.match(shell, /\.catch\(\(\) => \{ if \(live\) setFailed\(true\); \}\)/);
  assert.ok(shell.includes("General Accounting didn't load."));
  assert.match(shell, /<Button [^>]*onClick=\{retry\}[^>]*>Retry<\/Button>/);
  assert.match(shell, /const retry = \(\) => \{ setFailed\(false\); setAttempt\(n => n \+ 1\); \};/);
  assert.match(shell, /\}, \[attempt\]\);/, 'the request runs again when Retry bumps the attempt');
  assert.ok(shell.indexOf("General Accounting didn't load.") < shell.indexOf('<BookSwitch'), 'the failed page returns before anything else is drawn');
});

// What the page remembers is text (storage) and what the server sends is a whole number, and a grant can be taken
// away between visits: the remembered book counts only while this login still holds it.
test('the book the page opens on: the remembered one while the login still holds it, else the first', () => {
  const ci = { id: 1, code: 'CI', name: 'Colour Impressions' };
  const dp = { id: 2, code: 'DP', name: 'Darbi Print Pack' };
  assert.equal(gaPickBook([ci, dp], '2'), dp);
  assert.equal(gaPickBook([ci, dp], '1'), ci);
  assert.equal(gaPickBook([ci, dp], 2), dp, 'a number matches as well as text');
  for (const remembered of ['9', '0', '', 'abc', '2.0', '02', null, undefined]) {
    assert.equal(gaPickBook([ci, dp], remembered), ci, `remembered ${JSON.stringify(remembered)}`);
  }
  assert.equal(gaPickBook([dp], '1'), dp, 'a login holding only DP never lands on CI');
  for (const none of [[], null, undefined]) assert.equal(gaPickBook(none, '1'), null, 'nothing to pick from');
});

// The one rule behind both the book the page opens on and the book setBook accepts. An id is a whole number or its text
// (the server sends numbers; storage and URLs hand back text), and it names a book only while this login holds it. Anything
// else, a list or an object or a bigint that would print like an id, names nothing.
test('gaBookOf: a book is named by its number or its text, and only while the login holds it', () => {
  const ci = { id: 1, code: 'CI', name: 'Colour Impressions' };
  const dp = { id: 2, code: 'DP', name: 'Darbi Print Pack' };
  assert.equal(gaBookOf([ci, dp], 2), dp, 'the same object, so a page may hold on to it');
  assert.equal(gaBookOf([ci, dp], '2'), dp);
  assert.equal(gaBookOf([ci, dp], 1), ci);
  const notABook = [3, 0, -0, -1, 1.5, NaN, Infinity, '3', '', ' 2', '2 ', '2.0', '02', '1e0', '+2', 'abc', null, undefined,
    true, false, [2], ['2'], { id: 2 }, () => 2, 2n, Symbol('2')];
  for (const id of notABook) assert.equal(gaBookOf([ci, dp], id), null, `${typeof id} ${String(id)}`);
  assert.equal(gaBookOf([dp], 1), null, 'a login holding only DP cannot be moved onto CI');
  for (const none of [[], null, undefined, 'books', {}, 7]) assert.equal(gaBookOf(none, 1), null, `nothing to name: ${String(none)}`);
});

// The ERP's client code has never used Object.hasOwn (Chrome 93, Safari 15.4); it spells it hasOwnProperty.call, and Vite
// does not polyfill it. What General Accounting ships to the browser keeps to that baseline. (The server may use it freely.) The scan is
// General Accounting's own files only, as the .at( scan below is: the rest of the client is not this module's to hold to it.
const clientFiles = () => {
  const files = [];
  const walk = dir => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(new URL(`${e.name}/`, dir));
      else if (/\.jsx?$/.test(e.name)) files.push(new URL(e.name, dir));
    }
  };
  walk(new URL('../../client/src/', import.meta.url));
  return files;
};
const clientPath = f => f.pathname.split('/client/src/')[1];
// A file's code without its comments, so a comment that names what is banned (as this one does) is not a use of it.
const code = f => readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

test('no General Accounting client code uses Object.hasOwn: the ERP browser baseline predates it', () => {
  const general_accounting = clientFiles().filter(f => /\/general-accounting\//.test(clientPath(f)));
  assert.ok(general_accounting.length > 30, `non-vacuous: only ${general_accounting.length} General Accounting client files scanned`);
  const HAS_OWN = /\bObject\.hasOwn\s*\(/;
  for (const use of ['Object.hasOwn(x, k)', 'Object.hasOwn (x, k)']) assert.ok(HAS_OWN.test(use), `the pattern sees ${JSON.stringify(use)}`);
  assert.ok(!HAS_OWN.test('Object.prototype.hasOwnProperty.call(x, k)'), 'and not the spelling the client uses');
  const offenders = general_accounting.filter(f => HAS_OWN.test(code(f))).map(clientPath);
  assert.deepEqual(offenders, []);
  assert.ok(general_accounting.some(f => /Object\.prototype\.hasOwnProperty\.call\(/.test(code(f))), 'non-vacuous: the codebase\'s own spelling is what the scan sees');
});

// Nor does General Accounting's client code use Array.prototype.at (Chrome 92, Safari 15.4): the last of a list is list[list.length - 1], as it
// is everywhere else in the client. The scan is General Accounting's own files only (lib/, components/ and pages/ under a general_accounting directory):
// the rest of the client is not this module's to hold to it, and a merge that brings someone else's code in must not fail here.
test('no General Accounting client code uses .at(): the last of a list is list[list.length - 1]', () => {
  const general_accounting = clientFiles().filter(f => /\/general-accounting\//.test(clientPath(f)));
  assert.ok(general_accounting.length > 30, `non-vacuous: only ${general_accounting.length} General Accounting client files scanned`);
  const AT = /\.at\s*\(/;
  for (const use of ['list.at(-1)', 'list?.at(-1)', 'list.filter(x).at( -1 )', 'rows\n  .at(0)']) assert.ok(AT.test(use), `the pattern sees ${JSON.stringify(use)}`);
  for (const not of ['list[list.length - 1]', 'data(1)', 'format(2)', 'list.attr(1)', 'cat (1)']) assert.ok(!AT.test(not), `and not ${JSON.stringify(not)}`);
  const offenders = general_accounting.filter(f => AT.test(code(f))).map(clientPath);
  assert.deepEqual(offenders, []);
});

// And no screen of General Accounting keeps a list of the party group names: they are GA_PARTY_GROUPS (ga-groups.js), read by gaGroupKinds,
// and reach a screen as a group's is_party. Comments may name them; code may not.
test('no General Accounting client code spells the party group names: whether a group is a party\'s is the server\'s word', () => {
  const general_accounting = clientFiles().filter(f => /\/general-accounting\//.test(clientPath(f)));
  assert.ok(general_accounting.length > 30, `non-vacuous: only ${general_accounting.length} General Accounting client files scanned`);
  const NAME = /sundry\s+(debtors|creditors)/i;
  assert.ok(NAME.test('{ \'sundry debtors\': 1 }') && NAME.test('Sundry  Creditors'), 'the pattern sees the names');
  assert.deepEqual(general_accounting.filter(f => NAME.test(code(f))).map(clientPath), []);
});

// ── Ruling R60: the shell asks for /general-accounting/me again when the login's own grants change ──────────────────────────────
// GeneralAccountingAccess calls reloadMe after a grant or a revoke for the logged-in user's own id, so the books and roles the shell hands
// down follow at once, without a reload. What it is on afterwards is one pure rule (book.js): the book it was on, while the new
// answer still lists it; otherwise the first book of the new answer; and none at all when the login holds nothing any more.
test('R60: after a reload the shell stays on its book while the login still holds it, and falls back to the first, or to none', () => {
  const ci = { id: 1, code: 'CI', name: 'Colour Impressions', roles: ['admin'] };
  const dp = { id: 2, code: 'DP', name: 'Darbi Print Pack', roles: ['accountant'] };
  const dpNow = { ...dp, roles: ['accountant', 'admin'] };
  // still held: the NEW object, so the roles on the page are the new roles
  assert.equal(gaBookAfterReload([ci, dpNow], dp), dpNow, 'the same book, with the roles it has now');
  // a book granted meanwhile that sorts first does not pull the shell off the book it is on
  assert.equal(gaBookAfterReload([ci, dpNow], { id: 2 }), dpNow, 'a login that was on DP alone and was given CI stays on DP');
  assert.equal(gaBookAfterReload([ci, dp], { id: '2' }), dp, 'an id as text is the same id');
  // revoked: the first of what is left
  assert.equal(gaBookAfterReload([ci], dp), ci, 'DP was revoked: CI');
  assert.equal(gaBookAfterReload([dp, ci], ci), ci, 'CI still held, though it is no longer first');
  // nothing left: no book, which is the shell\'s one sentence for a login with no grant
  for (const none of [[], null, undefined]) assert.equal(gaBookAfterReload(none, dp), null, `books ${String(none)}`);
  // no current book (the first answer) or one that names nothing: the first
  for (const current of [null, undefined, {}, { id: null }, { id: 'abc' }, { id: 99 }, { id: [2] }, 2, 'DP']) {
    assert.equal(gaBookAfterReload([ci, dp], current), ci, `current ${JSON.stringify(current)}`);
  }
  // it is gaPickBook\'s rule, asked of the book that is on screen, and it changes neither list
  const books = Object.freeze([ci, dp]);
  assert.equal(gaBookAfterReload(books, dp), gaPickBook(books, dp.id));
});

test('R60: the shell exposes reloadMe beside setBook, to every page, through the one request for /general-accounting/me', () => {
  const shell = src('../../client/src/pages/general-accounting/GeneralAccounting.jsx').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
  assert.equal((shell.match(/api\.get\('\/general-accounting\/me'\)/g) || []).length, 1, 'one request for /general-accounting/me, used by the first load and by reloadMe');
  assert.match(shell, /const loadMe = \(\) => api\.get\('\/general-accounting\/me'\);/);
  assert.equal((shell.match(/loadMe\(\)/g) || []).length, 2, 'the first load and reloadMe both go through it');
  assert.match(shell, /const props = \{ me, book, can, setBook, reloadMe \};/, 'every route of the contract is given it');
  const start = shell.indexOf('const reloadMe = useCallback(');
  assert.ok(start >= 0, 'non-vacuous: reloadMe is where this pin looks for it');
  const body = shell.slice(start, shell.indexOf('}, []);', start));
  assert.match(body, /gaBookAfterReload\(answer\.books, bookRef\.current\)/, 'the book to stay on is the pure rule\'s answer, for the book on screen NOW');
  assert.match(body, /setRemembered\(next \? String\(next\.id\) : null\)/);
  assert.match(body, /setMe\(answer\)/);
  assert.match(body, /return answer;/, 'the promise settles with the answer, so the caller can wait for the shell to have it');
  assert.doesNotMatch(body, /\.catch\(/, 'a reload that failed fails for the caller too: nothing here swallows it');
  assert.match(shell, /useEffect\(\(\) => \{ bookRef\.current = book; \}, \[book\]\);/, 'the book on screen is kept in a ref by an effect, not written during a render');
});
