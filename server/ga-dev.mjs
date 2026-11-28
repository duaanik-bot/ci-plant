// A local server to walk the General Accounting module through in a browser (plan Task 19, step 5). It is NOT part of the app:
// nothing imports it, no test runs it, and the Vercel function (api/index.js) never reaches it. It lives in server/,
// not server/src/, because `embedded-postgres` has to resolve from this script's folder.
//
//   node server/ga-dev.mjs
//
//   GA_DEV_DIR   where it keeps everything it makes        default  $TMPDIR/ci-erp-ga-dev
//   GA_DEV_PORT  the API's port                            default  4941
//   GA_DEV_DEMO  'off' for books with nothing invented in them: no ERP demo seed (seedIfEmpty), no General Accounting demo
//                seeds (4b), no department-head limit; only the logins, the two books and their grants. For loading a real
//                company's own books (a Tally export, through Migration) on this Mac only.        default  on
//
// GA_DEV_DIR holds pgdata/ (the database), postgres.log (the last run's), jwt-secret, tokens.json and server.pid.
//
// What it does, in order:
//   1. starts an embedded Postgres of its own, kept in GA_DEV_DIR/pgdata, on a free port;
//   2. runs the app's own init() (the schema and the General Accounting migration) and the demo seed;
//   3. makes the stakeholder logins if they are not there (design 2026-11-20 §8.0 item 10), all invented @ga.dev addresses:
//      md (owner + approver + admin), acct (accountant), staff (finance staff), depthead (department head), auditor
//      (auditor), ca (advisor, titled "External CA") and plant (a plant admin with no General Accounting grant at all);
//   4. sets up both books with gaSetupBooks, their books beginning on 2026-04-01 (the full financial year 2026-27 the module
//      keeps; the app's own default and the test harness's stay as they are), and gives each login its roles on CI and DP;
//   4b. makes the demo in the CI book through every landed slice's own demo seed (DEMO_SEEDS below, in an order that works:
//      each finds what the ones before it made), dated in FY 2026-27 from April up to today and never after it, then limits
//      the department head's grant to the Printing department (PRN) Planning made. Each seed runs in a transaction of its own
//      (the GST link's in none: it calls the link's stand-in, and the link's functions open their own); one that fails is said
//      and the rest go on;
//   5. writes GA_DEV_DIR/tokens.json, { md: { token, user }, acct: {…}, …, plant: {…} }: the pair a browser keeps as
//      `ci_token` and `ci_user`, so the walkthrough signs in by writing those two keys and reloading;
//   6. serves the real Express app on GA_DEV_PORT, on the loopback addresses only (127.0.0.1 and ::1), never on the
//      network.
//
// Run it twice and nothing is doubled: the logins, the books, the years and the grants are all found again, every demo seed
// finds what it made and makes nothing twice, and what the walkthrough posted last time is still there. The books begin on
// 2026-04-01 only in a GA_DEV_DIR made from nothing (a book that is there is left as it is): to start from nothing, stop it and
// delete GA_DEV_DIR.
//
// Local by construction. DATABASE_URL is SET here, over whatever the shell holds, to the embedded Postgres on
// 127.0.0.1, and the escape hatch for remote schema work is deleted, so this can never reach the plant's database.
// The passwords are random and thrown away (the way in is the token, not the form), and the tokens are signed with
// a secret of its own, made once and kept in GA_DEV_DIR/jwt-secret, never with a JWT_SECRET the shell holds: a token
// signed with a real secret would be a real token. tokens.json and jwt-secret are mode 0600 and stay outside the repo.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const dir = path.resolve(process.env.GA_DEV_DIR || path.join(os.tmpdir(), 'ci-erp-ga-dev'));
const apiPort = Number(process.env.GA_DEV_PORT) || 4941;
const pgdata = path.join(dir, 'pgdata');
const tokensFile = path.join(dir, 'tokens.json');
const logFile = path.join(dir, 'postgres.log');
const pidFile = path.join(dir, 'server.pid');
const say = (...a) => console.log('[ga-dev]', ...a);
// What to do when Postgres will not start on the data directory (a lock file it cannot clear, or a folder a clean-up has
// half emptied). The directory holds the walkthrough's throwaway data and nothing else, so the way out is always this.
const RESET = `Stop any ga-dev that is running, delete ${dir} (it holds only the walkthrough's throwaway data), and run this again.`;

// The invented logins, one for each stakeholder of design §7. All are plant admins, as the test harness has its first ones: the
// plant `role` plays no part in General Accounting (ga-access.js), and plant@, an admin with no grant, is the login that shows it.
const LOGINS = Object.freeze({
  md:       { email: 'md@ga.dev',       name: 'Dev MD',              role: 'admin' },
  acct:     { email: 'acct@ga.dev',     name: 'Dev Accountant',      role: 'admin' },
  staff:    { email: 'staff@ga.dev',    name: 'Dev Finance Staff',   role: 'admin' },
  depthead: { email: 'depthead@ga.dev', name: 'Dev Department Head', role: 'admin' },
  auditor:  { email: 'auditor@ga.dev',  name: 'Dev Auditor',         role: 'admin' },
  ca:       { email: 'ca@ga.dev',       name: 'Dev CA',              role: 'admin' },
  plant:    { email: 'plant@ga.dev',    name: 'Dev Plant Admin',     role: 'admin' },
});
const GRANTS = [
  { email: LOGINS.md.email,       roles: ['owner', 'approver', 'admin'], books: ['CI', 'DP'] },
  { email: LOGINS.acct.email,     roles: ['accountant'],                 books: ['CI', 'DP'] },
  { email: LOGINS.staff.email,    roles: ['finance_staff'],              books: ['CI', 'DP'] },
  { email: LOGINS.depthead.email, roles: ['department_head'],            books: ['CI', 'DP'] },
  { email: LOGINS.auditor.email,  roles: ['auditor'],                    books: ['CI', 'DP'] },
  { email: LOGINS.ca.email,       roles: ['advisor'],                    books: ['CI', 'DP'], title: 'External CA' },
];

// The day the local demo's books begin: the whole financial year 2026-27, so entries dated today are in the books.
const BOOKS_BEGIN = '2026-04-01';
// 'off': the books get nothing invented (see GA_DEV_DEMO above).
const DEMO = (process.env.GA_DEV_DEMO || 'on').toLowerCase() !== 'off';

// The demo, in the CI book: each landed slice's own seed (the common brief's gaSeed<Slice>Demo), in an order that works. `args` gets the
// demo actors A (each { id, name, roles }) and today; `said` puts what a seed made in a line of the log.
//   compliance    first: the tax profile, the sourced rules (proposed by acct, the verified ones approved by md: two people), tax
//                 codes, HSN, the calendar, the returns that fell due before today recorded as filed (all but the latest)
//   core          before anything sells: the sales series DCC/26-27/, so every demo invoice is numbered in it
//   arap          the parties and their entries, June to November, through the forms (rates from the active rules)
//   integrations  after arap: links arap's customers to the ERP's demo customers, posts the ERP's invoices and the salary batch
//   planning      departments, ledgers, the budget, the monthly rent posted and paid from the demo bank (the latest month left due)
//   assets        after planning (its departments tag the assets): the income-tax depreciation rules proposed by acct and the
//                 verified ones reviewed by md, three invented assets, and the H1 depreciation run, submitted by acct, approved by md
//   collab        after arap: the Greyleaf bill draft with its PDF, the CA's comment, the accountant's answer, a task
//   intake        after collab: the sample invoice in the inbox with its fields read, and the sample Tally masters and Day Book
//                 committed (the Day Book's own November dates; its bank ledger is the sample's, not the demo bank)
//   banking       last of all that touch the demo bank: November's statement, matched, the capital sized to its opening, every
//                 earlier entry cleared by hand, one reconciliation as on its last day
//   gstlink       after every seed that posts (it reads the books they made): the GST link in test mode, the book's GSTIN connected to
//                 the stand-in's GST portal and IRP, the latest month before today's with a B2B invoice sent as GSTR-1 (not filed), a
//                 test IRN on that month's invoice; each step once in the book's life. `tx: false`: called with no transaction open
//   reports, shell  make nothing (they read the books); called so every slice is
const DEMO_SEEDS = [
  { name: 'compliance', module: './src/ga-compliance.js', fn: 'gaSeedComplianceDemo', args: ({ A, today }) => ({ actors: { acct: A.acct, md: A.md }, today }),
    said: o => `${o.rules} rules proposed, ${o.approved.length} approved, ${o.filed_count} filings recorded` },
  { name: 'core', module: './src/ga-numbering.js', fn: 'gaSeedCoreDemo', args: ({ A }) => ({ actors: { admin: A.md } }),
    said: o => `sales series ${o.series.map(s => s.prefix).join(', ')}` },
  { name: 'arap', module: './src/ga-arap.js', fn: 'gaSeedArapDemo', args: ({ A, today }) => ({ actors: { accountant: A.acct, approver: A.md }, today }),
    said: o => `${o.posted.length + o.more.length} entries in the books, ${o.waiting ? 1 : 0} waiting for an Approver${o.spread ? '' : ' (all in the first open month)'}` },
  { name: 'integrations', module: './src/ga-integrations.js', fn: 'gaSeedIntegrationsDemo',
    args: ({ A, today }) => ({ actors: { accountant: A.acct, approver: A.md }, erpDocs: true, today }),
    said: o => `${o.runs.length} runs, ${o.linked.length} ledgers linked to the ERP's customers` },
  { name: 'planning', module: './src/ga-planning.js', fn: 'gaSeedPlanningDemo', args: ({ A, today }) => ({ actors: { acct: A.acct, md: A.md }, runAsOf: today, post: true }),
    said: o => `made ${o.made.values} department values and ${o.made.budgets} budget; rent ${o.rent?.posted.length ?? 0} months posted, ${o.rent?.paid.length ?? 0} paid` },
  { name: 'assets', module: './src/ga-assets.js', fn: 'gaSeedAssetsDemo', args: ({ A }) => ({ actors: { acct: A.acct, md: A.md }, post: true }),
    said: o => `${o.assets.length} assets made${o.buy_note ? ` (typed in: ${o.buy_note})` : ''}, the H1 run ${o.posted ? 'posted' : `left a draft${o.post_note ? ` (${o.post_note})` : ''}`}` },
  { name: 'collab', module: './src/ga-collab.js', fn: 'gaSeedCollabDemo', args: ({ A }) => ({ actors: { md: A.md, acct: A.acct, ca: A.ca } }),
    said: o => `bill draft ${o.voucher_id} with its document, ${o.comment_ids.length} comments, a task` },
  { name: 'intake', module: './src/ga-intake.js', fn: 'gaSeedIntakeDemo', args: ({ A }) => ({ actors: { accountant: A.acct, approver: A.md } }),
    said: o => `the inbox invoice read (${o.fields_read} fields), the Day Book's ${o.vouchers.length} vouchers in the books${o.again ? ' (found again)' : ''}` },
  { name: 'banking', module: './src/ga-banking.js', fn: 'gaSeedBankingDemo', args: ({ A }) => ({ actors: { accountant: A.acct, approver: A.md } }),
    said: o => `reconciliation as on its last day, difference ${o.recon.difference_paise} paise` },
  { name: 'gstlink', module: './src/ga-gst-link-demo.js', fn: 'gaSeedGstLinkDemo', tx: false,
    args: ({ A, today }) => ({ actors: { md: A.md, acct: A.acct }, today }), said: o => o.note },
  { name: 'reports', module: './src/ga-reports-ext-store.js', fn: 'gaSeedReportsDemo', args: () => ({}), said: o => o.note },
  { name: 'shell', module: './src/ga-search.js', fn: 'gaSeedShellDemo', args: ({ A }) => ({ actors: { md: A.md } }), said: () => 'nothing to make' },
];

const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.unref();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The command line of a process, or '' when there is no such process.
const commandOf = pid => {
  try { return execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8' }); } catch { return ''; }
};
// The pid on the first line of a file, or 0.
const pidIn = file => {
  try { const n = Number(fs.readFileSync(file, 'utf8').split('\n')[0]); return Number.isInteger(n) && n > 1 ? n : 0; } catch { return 0; }
};

// A Postgres of ours that outlived a run (the run was killed hard, so its exit hook never stopped the cluster)
// still holds the data directory, and a second one cannot start on it. Stop it, but only if the pid in OUR data
// directory's postmaster.pid is a postgres running on OUR data directory (`-D <pgdata>`). A lock file whose pid now
// belongs to some other program, another cluster included, is left alone: Postgres clears a lock whose pid is dead, but
// it refuses to start while that pid is alive, whatever the program is, and this script will not delete a lock it cannot
// prove is stale. Postgres then does not start, and the message says to delete the data directory (RESET).
async function stopLeftoverPostgres() {
  const pid = pidIn(path.join(pgdata, 'postmaster.pid'));
  if (!pid || !commandOf(pid).includes(`-D ${pgdata}`)) return;
  say(`a Postgres from the last run (pid ${pid}) is still up on this data directory; stopping it`);
  process.kill(pid, 'SIGINT');
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); } catch { return; }
    await sleep(100);
  }
  throw new Error(`Postgres pid ${pid} did not stop. ${RESET}`);
}

fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
// Two servers on one data directory would fight over one Postgres, and the second would stop the first's. If server.pid
// names a live ga-dev, say so and leave it alone; a dead pid, or one that is now some other program, is a leftover.
const owner = pidIn(pidFile);
if (owner && owner !== process.pid && commandOf(owner).includes('ga-dev.mjs')) {
  console.error(`[ga-dev] already running (pid ${owner}) on ${dir}. Stop it first, or set GA_DEV_DIR to another folder.`);
  process.exit(1);
}
fs.writeFileSync(pidFile, `${process.pid}\n`);
process.on('exit', () => { if (pidIn(pidFile) === process.pid) fs.rmSync(pidFile, { force: true }); });
fs.rmSync(tokensFile, { force: true });        // a tokens.json that is there belongs to THIS run, never to one that is gone
await stopLeftoverPostgres().catch(e => { console.error('[ga-dev] could not start:', e.message); process.exit(1); });

// ── 1. Postgres ──────────────────────────────────────────────────────────────────────────────────
const { default: EmbeddedPostgres } = await import('embedded-postgres');
const pgLog = fs.createWriteStream(logFile, { flags: 'w' });
const port = await freePort();
const epg = new EmbeddedPostgres({
  databaseDir: pgdata, port, user: 'postgres', password: 'postgres', persistent: true,
  postgresFlags: ['-c', 'listen_addresses=127.0.0.1'],
  onLog: text => pgLog.write(text), onError: text => pgLog.write(String(text?.message ?? text ?? '')),
});
// Stops the cluster, if there is one to stop. Postgres that refused to start has already exited, and embedded-postgres'
// stop() waits for an exit it will never see again, so a dead child is not waited for.
const stopPostgres = async () => {
  const child = epg.process;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try { await epg.stop(); } catch {}
};
const fail = async e => { console.error('[ga-dev] could not start:', e?.message ?? e ?? '(no message; see the Postgres log)'); await stopPostgres(); process.exit(1); };

try {
  // No PG_VERSION means no cluster: either the first run, or one that died inside initdb, which leaves a
  // directory initdb will not use again.
  if (!fs.existsSync(path.join(pgdata, 'PG_VERSION'))) {
    fs.rmSync(pgdata, { recursive: true, force: true });
    await epg.initialise();
  }
  await epg.start();
} catch (e) { await fail(new Error(`Postgres did not start${e ? ` (${e.message ?? e})` : ''}. See ${logFile}. ${RESET}`)); }

// ── 2. The app's own database setup, against that Postgres and no other ───────────────────────────────
let secret = '';
const secretFile = path.join(dir, 'jwt-secret');
try { secret = fs.readFileSync(secretFile, 'utf8').trim(); } catch {}
if (secret.length < 32) { secret = randomBytes(32).toString('hex'); fs.writeFileSync(secretFile, `${secret}\n`, { mode: 0o600 }); }

process.env.DATABASE_URL = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;
process.env.JWT_SECRET = secret;
delete process.env.ALLOW_REMOTE_SCHEMA_SYNC;
delete process.env.LIVE_DB_ENV_FILE;

// Dynamic imports, after the environment is set: auth.js reads JWT_SECRET the moment it loads.
const db = await import('./src/db.js');
try {
  const pool = await db.connect();
  pool.on('error', () => {});                    // a Postgres that stops under an idle client is not news
  const at = await db.one('SELECT inet_server_port()::int AS port');
  if (at?.port !== port) throw new Error(`the pool is attached to Postgres port ${at?.port}, not the embedded one on ${port}`);
  await db.init();
  if (DEMO) {
    const { seedIfEmpty } = await import('./src/seed.js');
    await seedIfEmpty();
  } else say('GA_DEV_DEMO=off: no ERP demo seed');

  // ── 3. Logins ──────────────────────────────────────────────────────────────────────────────────
  const { default: bcrypt } = await import('bcryptjs');
  const ids = {};
  for (const [key, l] of Object.entries(LOGINS)) {
    const have = await db.one('SELECT id FROM users WHERE lower(email) = lower($1)', [l.email]);
    ids[key] = have ? have.id : (await db.one(
      `INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING id`,
      [l.name, l.email, bcrypt.hashSync(randomBytes(18).toString('base64url'), 10), l.role])).id;
  }

  // ── 4. The books and the grants ────────────────────────────────────────────────────────────────
  const { gaSetupBooks } = await import('./src/ga-setup.js');
  const setup = await db.tx((qc, oc) => gaSetupBooks(qc, oc, { booksBegin: BOOKS_BEGIN, grants: GRANTS, actor: 'system (ga-dev)' }));
  for (const b of setup.books) say(`book ${b.code}: ${b.created ? 'set up' : 'already there'}`);

  // ── 4b. The demo ───────────────────────────────────────────────────────────────────────────────
  const ci = setup.books.find(b => b.code === 'CI');
  const { plantDateStr } = await import('./src/plant-calendar.js');
  const today = plantDateStr();
  const actorOf = key => ({ id: ids[key], name: LOGINS[key].name, roles: GRANTS.find(g => g.email === LOGINS[key].email)?.roles ?? [] });
  const A = Object.fromEntries(Object.keys(LOGINS).filter(key => key !== 'plant').map(key => [key, actorOf(key)]));
  if (!DEMO) say('GA_DEV_DEMO=off: no General Accounting demo, no department-head limit');
  for (const seed of DEMO ? DEMO_SEEDS : []) {
    try {
      const run = (await import(seed.module))[seed.fn];
      const args = { bookId: ci.id, ...seed.args({ A, today }) };
      const out = seed.tx === false ? await run(args) : await db.tx((qc, oc) => run(qc, oc, args));
      say(`demo ${seed.name}: ${seed.said ? seed.said(out) : 'done'}`);
    } catch (e) {
      console.error(`[ga-dev] demo ${seed.name} failed (the rest go on): ${e?.message ?? e}`);
    }
  }
  // The department head reads its own department only: its grant on each book is limited to the Printing value Planning made there,
  // through the grant function Setup › Access uses (audited; a grant already limited so is left as it is).
  const { gaGrantAccess } = await import('./src/ga-admin.js');
  for (const b of DEMO ? setup.books : []) {
    const prn = await db.one(
      `SELECT v.id FROM ga_dimension_values v JOIN ga_dimensions d ON d.id = v.dimension_id
        WHERE v.book_id = $1 AND d.code = 'DEPT' AND v.code = 'PRN'`, [b.id]);
    if (!prn) continue;
    const roles = GRANTS.find(g => g.email === LOGINS.depthead.email).roles;
    const had = await db.one('SELECT scope FROM ga_access WHERE user_id = $1 AND book_id = $2', [ids.depthead, b.id]);
    const already = JSON.stringify(had?.scope?.dimension_values ?? []) === JSON.stringify([prn.id]);
    await db.tx((qc, oc) => gaGrantAccess(qc, oc, { user_id: ids.depthead, book_id: b.id, roles, scope: { dimension_values: [prn.id] } }, A.md));
    say(`depthead: ${b.code} ${already ? 'already limited' : 'limited'} to Printing (PRN)`);
  }

  // ── 5. Tokens ──────────────────────────────────────────────────────────────────────────────────
  // Signed as /auth/login signs a "keep me signed in" session: { id, name, role }, no expiry. `user` is the shape
  // /auth/me answers (userView in auth.js); the app shell fetches the real one on load anyway.
  const { default: jwt } = await import('jsonwebtoken');
  const { JWT_SECRET } = await import('./src/auth.js');
  if (JWT_SECRET !== secret) throw new Error('auth.js signed with a secret other than this one');
  const out = {};
  for (const [key, l] of Object.entries(LOGINS)) {
    const u = await db.one(
      `SELECT id, name, email, role, modules, sections, fluence_tabs, machine_ids, landing_path,
              xs_approver, is_management, reverse_approver, avs_approver FROM users WHERE id = $1`, [ids[key]]);
    out[key] = {
      token: jwt.sign({ id: u.id, name: u.name, role: u.role }, JWT_SECRET),
      user: {
        id: u.id, name: u.name, email: u.email, role: u.role,
        modules: u.modules ?? null, sections: u.sections ?? null, fluence_tabs: u.fluence_tabs ?? null,
        machine_ids: u.machine_ids ?? null, landing_path: u.landing_path ?? null,
        xs_approver: +(u.xs_approver ?? 0), is_management: +(u.is_management ?? 0),
        reverse_approver: +(u.reverse_approver ?? 0), avs_approver: +(u.avs_approver ?? 0),
      },
    };
  }
  fs.writeFileSync(`${tokensFile}.tmp`, `${JSON.stringify(out, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(`${tokensFile}.tmp`, tokensFile);

  // ── 6. Serve ───────────────────────────────────────────────────────────────────────────────────
  const { default: app } = await import('./src/app.js');
  // Loopback only: this is a one-machine walkthrough server with admin logins, and nothing on the network should reach it.
  // Vite listens on ::1 here and a browser or a proxy may resolve `localhost` to either loopback address, so both are
  // bound; a machine without IPv6 has the one.
  const listen = host => new Promise((resolve, reject) => {
    const server = app.listen(apiPort, host, resolve);
    server.once('error', reject);
  });
  await listen('127.0.0.1');
  await listen('::1').catch(e => { if (!['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(e?.code)) throw e; });

  // The tokens must be ones this very server accepts. What each login may do is not checked: a walkthrough changes
  // grants, and the next start must not refuse to run because of it.
  for (const [key, { token }] of Object.entries(out)) {
    const res = await fetch(`http://127.0.0.1:${apiPort}/api/general-accounting/me`, { headers: { authorization: `Bearer ${token}` } });
    if (res.status !== 200) throw new Error(`GET /api/general-accounting/me as ${key} answered ${res.status}: the token was not accepted`);
  }
} catch (e) {
  if (e?.code === 'EADDRINUSE') await fail(new Error(`port ${apiPort} is in use; set GA_DEV_PORT to another`));
  await fail(e);
}

say(`data     ${dir}`);
say(`postgres 127.0.0.1:${port} (its own, kept between runs)`);
say(`logins   ${Object.values(LOGINS).map(l => l.email).join(', ')}   (tokens: ${tokensFile})`);
say(`ready    http://localhost:${apiPort}/api`);
