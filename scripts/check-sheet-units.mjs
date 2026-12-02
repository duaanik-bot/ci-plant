// Sheet-unit self-check. Exits non-zero when any open plan or live job card has
// parent-sheet figures that do not add up against the live masters, so it can
// gate a deploy, run daily, or be pointed at prod on demand.
//
//   node scripts/check-sheet-units.mjs                 # $DATABASE_URL
//   node scripts/check-sheet-units.mjs --url <conn>    # an explicit database
//   node scripts/check-sheet-units.mjs --json          # machine-readable
//   node scripts/check-sheet-units.mjs --before-cutting  # only cards not yet cut
//
// Read-only: it selects and prints, it never writes. The logic is NOT here — it
// is server/src/sheet-units-scan.js, the same function the Planning page alarm
// and the CI fixture test call, so the three can never disagree.
//
// WHY (CI-JC-0991, Nov 2026): SW-066 was planned with no child size on its
// master; the 1:1 guess locked 2,725 parent sheets for a job needing 1,363,
// the card was minted and finalised on it, and the board was issued — while
// the very same card printed "No. of Cuts 2". See server/src/sheet-units.js.
const arg = f => (process.argv.includes(f) ? process.argv[process.argv.indexOf(f) + 1] : null);
const raw = arg('--url') || process.env.DATABASE_URL || '';
const url = raw.replace(/\\n/g, '').trim();
if (!url) {
  console.error('No database. Pass --url <conn> or set DATABASE_URL.');
  process.exit(2);
}
process.env.DATABASE_URL = url;
const host = (url.match(/@([^/:?]+)/) || [])[1] || '?';
const who = (url.match(/postgres\.([a-z0-9]+):/) || [])[1];

const db = await import('../server/src/db.js');
await db.connect();
const { scanSheetUnits } = await import('../server/src/sheet-units-scan.js');
const out = await scanSheetUnits({ cardsOnlyBeforeCutting: process.argv.includes('--before-cutting') });
try { await (await db.connect())?.end?.(); } catch {}

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(out, null, 2));
} else {
  console.log(`Sheet-unit check — ${host}${who ? ` (${who})` : ''} · ${out.scanned.lines} open plans, ${out.scanned.cards} live cards scanned\n`);
  const tag = x => (x.cutting_done
    ? (x.master_changed_after_cut ? ' — already cut; master edited since (history)' : ' — already cut (record / stock true-up)')
    : ' — NOT YET CUT: stop it');
  if (!out.actionable) console.log('✓ No plan or card that is still to be cut fails the check.');
  if (out.lines.length) {
    console.log(`${out.lines.some(l => !l.cutting_done) ? '✗' : 'i'} ${out.lines.length} plan(s) whose parent sheets do not match the cuts the board gives today`);
    for (const l of out.lines) {
      console.log(`  line ${l.line_id} (${l.status}) ${l.code} — ${l.product}${l.jc_number ? ` · ${l.jc_number}` : ''} · PO ${l.po}${tag(l)}`);
      console.log(`        ${l.why}`);
    }
    console.log('');
  }
  if (out.cards.length) {
    const live = out.cards.filter(c => !c.cutting_done), done = out.cards.filter(c => c.cutting_done);
    console.log(`${live.length ? '✗' : 'i'} ${out.cards.length} job card(s) that do not add up — ${live.length} not yet cut, ${done.length} already cut`);
    for (const c of [...live, ...done]) {
      console.log(`  ${c.jc_number} (${c.status}) [${c.codes.join(', ')}]${tag(c)}`);
      console.log(`        ${c.message}`);
    }
  }
}
// Fails only on what can still be stopped — see scanSheetUnits.
process.exit(out.actionable ? 1 : 0);
