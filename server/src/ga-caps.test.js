import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GA_CAPABILITIES, GA_ROLES, gaCan, gaRolesWith } from '../../client/src/lib/general-accounting/caps.js';
import * as serverRules from './ga-rules.js';

// The capability table of design 2026-11-20 §7, cell by cell. The table below is the design's, copied as it is drawn there (a ✓
// where the role holds the capability; "(scoped)" is a property of the grant, not of the role, and is held by ga-access.js), and
// caps.js must say the same of every one of its 15 × 9 cells.
const DESIGN_TABLE = `
| Capability   | viewer | accountant | approver | admin | owner | finance_staff | department_head | auditor | advisor |
| view         | ✓      | ✓          | ✓        | ✓     | ✓     | ✓             | ✓               | ✓       | ✓       |
| enter        |        | ✓          | ✓        |       | ✓     | ✓             |                 |         |         |
| ledger       |        | ✓          |          | ✓     | ✓     |               |                 |         |         |
| import       |        | ✓          |          | ✓     | ✓     |               |                 |         |         |
| approve      |        |            | ✓        |       | ✓     |               |                 |         |         |
| admin        |        |            |          | ✓     | ✓     |               |                 |         |         |
| reconcile    |        | ✓          |          |       | ✓     | ✓             |                 |         |         |
| compliance   |        | ✓          |          |       | ✓     |               |                 |         | ✓       |
| rule_propose |        | ✓          |          | ✓     | ✓     |               |                 |         | ✓       |
| rule_review  |        | ✓          |          | ✓     | ✓     |               |                 |         |         |
| budget       |        | ✓          |          | ✓     | ✓     |               | ✓               |         |         |
| collaborate  | ✓      | ✓          | ✓        | ✓     | ✓     | ✓             | ✓               | ✓       | ✓       |
| assign       |        | ✓          | ✓        | ✓     | ✓     | ✓             | ✓               |         |         |
| integrate    |        | ✓          |          | ✓     | ✓     |               |                 |         |         |
| audit        |        | ✓          | ✓        | ✓     | ✓     |               |                 | ✓       |         |
`;

const rows = DESIGN_TABLE.trim().split('\n').map(line => line.split('|').slice(1, -1).map(cell => cell.trim()));
const [head, ...body] = rows;
const roles = head.slice(1);

test('the design table reads as drawn: nine roles, fifteen capabilities', () => {
  assert.deepEqual(roles, ['viewer', 'accountant', 'approver', 'admin', 'owner', 'finance_staff', 'department_head', 'auditor', 'advisor']);
  assert.equal(body.length, 15);
  for (const row of body) assert.equal(row.length, 10, row[0]);
  for (const cell of body.flatMap(row => row.slice(1))) assert.ok(cell === '' || cell === '✓', `a cell is a tick or nothing: ${cell}`);
});

test('caps.js: the nine roles in the design\'s order, the fifteen capabilities in its order', () => {
  assert.deepEqual([...GA_ROLES], roles);
  assert.deepEqual([...GA_CAPABILITIES], body.map(row => row[0]));
  assert.ok(Object.isFrozen(GA_ROLES) && Object.isFrozen(GA_CAPABILITIES));
});

test('every cell of the table: a role alone holds a capability exactly where the design ticks it', () => {
  let cells = 0;
  for (const [cap, ...ticks] of body) {
    roles.forEach((role, i) => {
      assert.equal(gaCan([role], cap), ticks[i] === '✓', `${role} / ${cap}`);
      cells += 1;
    });
    assert.deepEqual(gaRolesWith(cap), roles.filter((_, i) => ticks[i] === '✓'), `the roles that hold ${cap}`);
  }
  assert.equal(cells, 135);
});

test('roles combine: a login holds a capability when any of its roles does', () => {
  assert.equal(gaCan(['viewer', 'approver'], 'approve'), true);
  assert.equal(gaCan(['auditor', 'advisor'], 'compliance'), true, 'the advisor\'s');
  assert.equal(gaCan(['auditor', 'advisor'], 'enter'), false, 'neither keys in');
  assert.equal(gaCan(['department_head', 'finance_staff'], 'budget'), true);
  assert.equal(gaCan(['department_head', 'finance_staff'], 'reconcile'), true);
  assert.equal(gaCan(['department_head', 'finance_staff'], 'rule_review'), false);
  // the MD's grant: owner, approver and admin, which between them hold everything
  for (const cap of GA_CAPABILITIES) assert.equal(gaCan(['owner', 'approver', 'admin'], cap), true, cap);
  for (const cap of GA_CAPABILITIES) assert.equal(gaCan(['owner'], cap), true, `owner alone: ${cap}`);
});

test('anything unrecognised is no, and gaRolesWith hands back a new list each time', () => {
  for (const cap of ['export', 'delete', 'post', 'constructor', 'toString', '__proto__', 'hasOwnProperty', '', undefined, null, 7]) {
    assert.equal(gaCan([...GA_ROLES], cap), false, String(cap));
    assert.deepEqual(gaRolesWith(cap), [], String(cap));
  }
  for (const r of [['superuser'], ['Owner'], ['owner '], ['constructor'], [''], [null], []]) assert.equal(gaCan(r, 'view'), false, JSON.stringify(r));
  for (const r of [undefined, null, 'owner', {}, { 0: 'owner', length: 1 }]) assert.equal(gaCan(r, 'view'), false, String(r));
  const a = gaRolesWith('approve');
  a.push('viewer');
  assert.deepEqual(gaRolesWith('approve'), ['approver', 'owner'], 'what a caller does to its copy changes nothing');
});

test('the server reads the very same table', () => {
  assert.equal(serverRules.gaCan, gaCan);
  assert.equal(serverRules.GA_ROLES, GA_ROLES);
  assert.equal(serverRules.gaRolesWith, gaRolesWith);
  assert.equal(serverRules.GA_CAPABILITIES, GA_CAPABILITIES);
});
