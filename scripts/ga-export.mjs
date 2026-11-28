// A local backup of General Accounting (design 2026-11-20 §8.6; MASTER §4 C8): every ga_* table as one CSV file, and a manifest of the
// tables, their row counts, their columns and each file's SHA-256, read in ONE read-only snapshot.
//
//   node scripts/ga-export.mjs                              back up $DATABASE_URL (default: the local database) into ./ga-backup-<time>
//   node scripts/ga-export.mjs --out ./my-backup            into that folder (it must be new or empty)
//   node scripts/ga-export.mjs --no-files                   leave out the files of the documents (ga_documents.content)
//   node scripts/ga-export.mjs --i-know-this-is-remote      allow a database that is not on this machine
//
// It only reads: one transaction, REPEATABLE READ and READ ONLY, rolled back at the end, so no table, row or counter changes. That is
// also why it writes no audit row (an audit row is a write): the exports made in the app are audited; this backup of the database
// itself is the operator's, run on the machine. A database that is not on localhost / 127.0.0.1 / ::1 is refused before any connection
// is made unless --i-know-this-is-remote is passed. The host judged is the one pg will really connect to, read from the client it
// builds (a ?host= parameter wins over the host before the '@', and PGHOST fills in for a URL that names none), as scripts/ga-setup.mjs
// judges it. The password is never printed.
//
// Each CSV has a header row of the table's columns. Money (NUMERIC) is written as the database holds it, in rupees; dates as text;
// instants in ISO 8601 (UTC); JSON and arrays as JSON; bytes (a document's file) as base64. Restoring a book from a backup is wave 2.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

const DEFAULT_LOCAL = 'postgresql://postgres:postgres@localhost:5439/cierp';
const args = process.argv.slice(2);
const flag = name => args.includes(name);
const option = name => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
const REMOTE_OK = flag('--i-know-this-is-remote');
const FILES = !flag('--no-files');
const url = process.env.DATABASE_URL || DEFAULT_LOCAL;
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
const out = path.resolve(option('--out') || `ga-backup-${stamp}`);
const shown = (() => { try { const u = new URL(url); if (u.password) u.password = '***'; return u.href; } catch { return '(DATABASE_URL could not be read)'; } })();

const client = (() => {
  try {
    return new pg.Client({ connectionString: url, ssl: /supabase|amazonaws|render|neon/.test(url) ? { rejectUnauthorized: false } : undefined });
  } catch { return null; }
})();
const host = typeof client?.host === 'string' && client.host ? client.host.toLowerCase() : null;
const LOCAL = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';

if (!client) {
  console.error(`ga-export: DATABASE_URL could not be read: ${shown}`);
  process.exit(2);
}
if (!LOCAL && !REMOTE_OK) {
  console.error('ga-export: refused. This database is not on this machine:');
  console.error(`  host: ${host ?? '(no host could be read from DATABASE_URL)'}`);
  console.error('  The backup only reads, but it is meant for the local database. Pass --i-know-this-is-remote to read a remote one.');
  process.exit(2);
}
if (fs.existsSync(out) && fs.readdirSync(out).length) {
  console.error(`ga-export: refused. ${out} is not empty; name a new folder with --out.`);
  process.exit(2);
}

// A value as one CSV field: text quoted when it must be, a formula-looking text with an apostrophe in front (so a spreadsheet opening
// the backup runs nothing), JSON for objects and arrays, ISO for instants, base64 for bytes.
function field(value) {
  if (value === null || value === undefined) return '';
  let text;
  if (Buffer.isBuffer(value)) text = value.toString('base64');
  else if (value instanceof Date) text = value.toISOString();
  else if (typeof value === 'object') text = JSON.stringify(value);
  else text = String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

try {
  await client.connect();
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const { rows: tables } = await client.query(
    `SELECT c.table_name, c.column_name, c.data_type FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
      WHERE c.table_schema = 'public' AND c.table_name LIKE 'ga\\_%' ESCAPE '\\'
      ORDER BY c.table_name, c.ordinal_position`);
  const byTable = new Map();
  for (const t of tables) {
    if (!byTable.has(t.table_name)) byTable.set(t.table_name, []);
    byTable.get(t.table_name).push(t);
  }
  if (!byTable.size) throw new Error('No ga_* tables in this database.');
  fs.mkdirSync(out, { recursive: true });
  const manifest = [];
  for (const [table, columns] of byTable) {
    if (!/^ga_[a-z0-9_]+$/.test(table)) continue;
    const select = columns.map(c => (c.data_type === 'bytea' && !FILES ? `NULL AS "${c.column_name}"` : `"${c.column_name}"`)).join(', ');
    const order = columns.some(c => c.column_name === 'id') ? ' ORDER BY id' : '';
    const { rows } = await client.query(`SELECT ${select} FROM "${table}"${order}`);
    const names = columns.map(c => c.column_name);
    const lines = [names.map(field).join(','), ...rows.map(r => names.map(n => field(r[n])).join(','))];
    const body = `${lines.join('\r\n')}\r\n`;
    const file = `${table}.csv`;
    fs.writeFileSync(path.join(out, file), body);
    manifest.push({ table, file, rows: rows.length, columns: names, sha256: crypto.createHash('sha256').update(body).digest('hex'),
      ...(columns.some(c => c.data_type === 'bytea') && !FILES ? { files: 'left out (--no-files)' } : {}) });
    console.log(`  ${table.padEnd(28)} ${String(rows.length).padStart(8)} rows`);
  }
  await client.query('ROLLBACK');
  fs.writeFileSync(path.join(out, 'manifest.json'), `${JSON.stringify({
    made_at: new Date().toISOString(), database: { host, url: shown }, snapshot: 'one REPEATABLE READ, READ ONLY transaction, rolled back',
    tables: manifest, total_rows: manifest.reduce((n, m) => n + m.rows, 0),
    note: 'Written by scripts/ga-export.mjs. It only reads, so it writes no audit row. Money is in rupees as the database holds it.',
  }, null, 2)}\n`);
  console.log(`ga-export: ${manifest.length} tables, ${manifest.reduce((n, m) => n + m.rows, 0)} rows, into ${out}`);
} catch (e) {
  try { await client.query('ROLLBACK'); } catch { /* no transaction to end */ }
  console.error(`ga-export: ${e.message}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
