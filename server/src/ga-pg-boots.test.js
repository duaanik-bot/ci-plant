import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gaBootPg } from './ga-pg-harness.js';

// The harness runs one boot after another in a process, and what the app keeps in module memory outlives each
// boot (ga-pg-harness.js says so at the top). General Accounting holds who-may-do-what for 10 s (ga-access.js),
// and user ids start again from 1 in every new database, so without help the second boot's viewer would be
// served the first boot's viewer's grant. close() forgets the lot.
// Opt-in, because it boots two throwaway Postgres databases:
//   cd server && GA_PG=1 node --test src/ga-pg-boots.test.js
const gate = { skip: process.env.GA_PG === '1' ? false : 'set GA_PG=1' };

test('a second boot in the same process is not served the first boot\'s grants', gate, async () => {
  let viewerId, bookId, heldAt;
  const first = await gaBootPg('boots-first');
  try {
    viewerId = first.users.viewer.id;
    bookId = (await first.db.one(`SELECT id FROM ga_books WHERE code = 'CI'`)).id;
    assert.equal((await first.call('GET', `/general-accounting/books/${bookId}/groups`, null, 'viewer')).status, 200);   // the grant is now held
    heldAt = Date.now();
  } finally { await first.close(); }

  // The same ids, but no book and no grant at all.
  const second = await gaBootPg('boots-second', { setup: false });
  try {
    assert.equal(second.users.viewer.id, viewerId, 'user ids repeat from one boot to the next: that is the trap');
    const r = await second.call('GET', `/general-accounting/books/${bookId}/groups`, null, 'viewer');
    assert.ok(Date.now() - heldAt < 10_000, 'this machine took over 10 s between the boots, so the hold had run out anyway and this proves nothing');
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'GA_FORBIDDEN');
  } finally { await second.close(); }
});
