// Loads GA's ERP additions list into the ERP: the customers, suppliers, materials and draft products a Tally book uses that the ERP
// lacks (design 2026-11-27 §8.6, R5; plan docs/superpowers/plans/2026-11-27-ga-tally-items-orders.md Task 9). ERP code: it makes the
// rows through the ERP's own doors (server/src/erp-additions.js), never through GA.
//
//   DATABASE_URL=<the ERP database> node scripts/erp-additions-load.mjs <list.json>                   dry run: counts only, nothing written
//   DATABASE_URL=<the ERP database> node scripts/erp-additions-load.mjs <list.json> --apply           load it, in one transaction
//   DATABASE_URL=<a live database>  node scripts/erp-additions-load.mjs <list.json> --apply --live    load the CHECKED rows there
//   … --out <results.json>                                                                           where the result file goes
//
// <list.json> is the file Migration › Items › Additions downloads. The result file (default: beside the list, <list>-results.json,
// readable by its owner only) is { book_id, made_at, results: [{ key, erp_id, made }], left_out: [{ key, why }] }: Migration takes it
// back ("Take the results back"), which turns every "add" into a match.
//
// Safety:
//   • DATABASE_URL is required — there is no default database.
//   • The host pg would connect to is judged before anything connects. localhost, 127.0.0.1 and ::1 are local; any other host is live,
//     refused unless --live is passed, and a --live run leaves every unchecked row out.
//   • A row made before is found again and never made twice (erp-additions.js says how), so a run can be repeated.
//   • Nothing printed names a party or an item, and the URL's password is never printed.
//   • It calls db.js connect() and one tx() — never init(), which would apply the schema.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const LIVE = args.includes('--live');
const outAt = args.indexOf('--out');
const OUT = outAt >= 0 ? args[outAt + 1] : null;
const file = args.find((a, i) => !a.startsWith('--') && (outAt < 0 || i !== outAt + 1));
const USAGE = 'Usage: node scripts/erp-additions-load.mjs <list.json> [--apply] [--live] [--out <results.json>]';

function stop(message) {
  console.error(message);
  process.exit(2);
}

if (!file || (outAt >= 0 && (!OUT || OUT.startsWith('--')))) stop(USAGE);
const url = process.env.DATABASE_URL ?? '';
if (!url.trim()) stop('Set DATABASE_URL to the ERP database to load into. There is no default.');

// Nothing here connects: erp-additions.js and the modules it reads (db.js among them) only connect inside connect().
const { erpAdditionsPlan, erpHostIsLocal, erpHostOf, erpLoadAdditions } = await import('../server/src/erp-additions.js');
const host = erpHostOf(url);
const local = erpHostIsLocal(url);
if (!local && !LIVE) stop(`Refusing ${host ?? '(a DATABASE_URL pg cannot read)'}: not a local database. Pass --live to load the checked rows there.`);

let list;
try { list = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { stop(`Could not read the list (${e.code ?? e.message}).`); }

const KINDS = [['customer', 'customers'], ['vendor', 'vendors'], ['material', 'materials'], ['product', 'products']];
const byKind = rows => KINDS.map(([k, label]) => `${label} ${rows.filter(r => r.kind === k).length}`).join(', ');
const byWhy = leftOut => {
  const counts = new Map();
  for (const l of leftOut) counts.set(l.why, (counts.get(l.why) ?? 0) + 1);
  return counts.size ? [...counts].map(([why, n]) => `${n} ${why}`).join('; ') : 'none';
};
const where = `${host} (${local ? 'local' : 'LIVE'})`;
const plan = erpAdditionsPlan(list, { live: LIVE });

if (!APPLY) {
  console.log(`Dry run for ${where}. Nothing is written; pass --apply to load.`);
  console.log(`  would load: ${byKind(plan.take)}`);
  console.log(`  would leave out: ${byWhy(plan.left_out)}`);
  process.exit(0);
}

const db = await import('../server/src/db.js');
const kindOf = new Map(plan.take.map(r => [r.key, r.kind]));
let out;
try {
  await db.connect();
  out = await db.tx((qc, oc) => erpLoadAdditions(qc, oc, list, { live: LIVE, by: 'ERP additions loader' }));
} catch (e) {
  console.error(`Nothing was loaded: ${e.message}`);
  process.exit(1);
}
const target = OUT ?? path.join(path.dirname(file), `${path.basename(file, '.json')}-results.json`);
fs.writeFileSync(target, `${JSON.stringify({ book_id: list?.book_id ?? null, made_at: new Date().toISOString(), ...out }, null, 2)}\n`, { mode: 0o600 });
fs.chmodSync(target, 0o600);
const rowsOf = made => out.results.filter(r => r.made === made).map(r => ({ kind: kindOf.get(r.key) }));
console.log(`Loaded into ${where}.`);
console.log(`  made: ${byKind(rowsOf(true))}`);
console.log(`  found again: ${byKind(rowsOf(false))}`);
console.log(`  left out: ${byWhy(out.left_out)}`);
console.log(`  results: ${target}`);
process.exit(0);
