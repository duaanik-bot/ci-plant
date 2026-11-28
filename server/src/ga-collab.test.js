import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as K from '../../client/src/lib/general-accounting/collab.js';
import { GA_ROLES } from '../../client/src/lib/general-accounting/caps.js';
import { gaMailtoUrl, gaWhatsAppUrl } from '../../client/src/components/general-accounting/shell/model.js';
import { gaCleanFileName, gaDecodeFile, gaSniffMime } from './ga-collab.js';

// Collaboration and access, the pure half (client/src/lib/general-accounting/collab.js, read by the screens and the server alike), the
// file checks of ga-collab.js, and source pins on the slice's routes, writes, screens and migration. The writes themselves, against a
// real database, are ga-pg-collab.test.js (GA_PG=1).

const refusal = field => e => e.status === 400 && e.body?.code === 'GA_BAD_INPUT' && e.body.field === field;
const code = f => readFileSync(new URL(f, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

// ── The records ───────────────────────────────────────────────────────────────────────────────────────────────────────────

test('the records the panel sits on, and where each one opens', () => {
  assert.deepEqual(K.GA_RECORD_KINDS, ['voucher', 'bill', 'bank_recon', 'compliance_item', 'budget', 'tax_rule', 'document', 'ledger', 'asset']);
  for (const kind of K.GA_RECORD_KINDS) assert.equal(K.gaIsRecordEntity(kind), true, kind);
  for (const bad of ['constructor', '__proto__', 'Voucher', '', null, 7, 'toString']) assert.equal(K.gaIsRecordEntity(bad), false, String(bad));
  assert.equal(K.gaRecordPath('voucher', 12), '/general-accounting/vouchers/12');
  assert.equal(K.gaRecordPath('voucher', '12'), '/general-accounting/vouchers/12');
  assert.equal(K.gaRecordPath('ledger', 4), '/general-accounting/reports/ledger?ledger=4');
  assert.equal(K.gaRecordPath('bill', 9, { voucher_id: 31 }), '/general-accounting/vouchers/31', 'a bill opens the voucher that raised it');
  assert.equal(K.gaRecordPath('bill', 9), '/general-accounting/my-work?record=bill:9');
  for (const kind of ['bank_recon', 'compliance_item', 'budget', 'tax_rule', 'document', 'asset']) {
    assert.equal(K.gaRecordPath(kind, 5), `/general-accounting/my-work?record=${kind}:5`, kind);
  }
  assert.equal(K.gaRecordPath('nonsense', 5), '/general-accounting/my-work');
  assert.equal(K.gaRecordPath('voucher', 0), '/general-accounting/my-work');
  assert.deepEqual(K.gaRecordFromQuery('voucher:12'), { entity: 'voucher', id: 12 });
  assert.deepEqual(K.gaRecordFromQuery('compliance_item:3'), { entity: 'compliance_item', id: 3 });
  for (const bad of ['voucher', 'voucher:', 'voucher:x', 'nonsense:1', 'voucher:0', 'constructor:1', '', null, 'voucher:12:3']) {
    assert.equal(K.gaRecordFromQuery(bad), null, String(bad));
  }
  assert.equal(K.gaRecordLabel('compliance_item'), 'Compliance item');
  assert.equal(K.gaRecordNoun('bank_recon'), 'bank reconciliation');
  assert.equal(K.gaDayText('2026-11-19'), '19 Nov 2026');
  assert.equal(K.gaDayText('2026-02-30'), '—');
});

// ── Who may do what ────────────────────────────────────────────────────────────────────────────────────────────────────────

test('the outside reviewers comment and download and change nothing; everyone else who collaborates uploads; tasks are given by the assign roles', () => {
  const can = roles => K.gaCollabCan(roles);
  for (const roles of [['auditor'], ['advisor'], ['auditor', 'advisor']]) {
    assert.deepEqual(can(roles), { comment: true, download: true, upload: false, assign: false, reviewer: true }, roles.join());
  }
  assert.deepEqual(can(['viewer']), { comment: true, download: true, upload: true, assign: false, reviewer: false }, 'the design table: collaborate includes upload');
  for (const role of ['accountant', 'approver', 'admin', 'owner', 'finance_staff', 'department_head']) {
    assert.deepEqual(can([role]), { comment: true, download: true, upload: true, assign: true, reviewer: false }, role);
  }
  assert.deepEqual(can(['advisor', 'accountant']), { comment: true, download: true, upload: true, assign: true, reviewer: false }, 'a reviewer who also keeps the books is not a reviewer');
  for (const nothing of [[], null, undefined, ['superuser']]) {
    assert.deepEqual(can(nothing), { comment: false, download: false, upload: false, assign: false, reviewer: false }, String(nothing));
  }
  assert.deepEqual(K.GA_REVIEWER_ROLES, ['auditor', 'advisor']);
});

test('a task is done by the person it is for, the person who gave it, or an admin; cancelled by the giver or an admin; only while open', () => {
  const task = { status: 'open', assignee_id: 5, created_by_id: 7 };
  assert.deepEqual(K.gaTaskCan(task, 5, ['viewer']), { done: true, cancel: false }, 'the person it is for');
  assert.deepEqual(K.gaTaskCan(task, 7, ['accountant']), { done: true, cancel: true }, 'the person who gave it');
  assert.deepEqual(K.gaTaskCan(task, 9, ['admin']), { done: true, cancel: true }, 'an admin of the book');
  assert.deepEqual(K.gaTaskCan(task, 9, ['owner']), { done: true, cancel: true }, 'the owner administers');
  assert.deepEqual(K.gaTaskCan(task, 9, ['accountant', 'approver']), { done: false, cancel: false }, 'anyone else');
  assert.deepEqual(K.gaTaskCan(task, '5', []), { done: true, cancel: false }, 'an id as text is the same id');
  for (const status of ['done', 'cancelled']) assert.deepEqual(K.gaTaskCan({ ...task, status }, 7, ['admin']), { done: false, cancel: false }, status);
  assert.deepEqual(K.gaTaskCan(task, null, []), { done: false, cancel: false });
});

test('a document comes off a record by whoever put it there or uploaded it, or an admin; never by a reviewer; never off a posted voucher', () => {
  const link = { linked_by_id: 4 };
  const doc = { uploaded_by_id: 6 };
  const may = (userId, roles, locked = false) => K.gaUnlinkCan({ link, document: doc, userId, roles, locked });
  assert.equal(may(4, ['viewer']), true, 'who attached it');
  assert.equal(may(6, ['accountant']), true, 'who uploaded it');
  assert.equal(may(9, ['admin']), true, 'an admin');
  assert.equal(may(9, ['accountant']), false, 'anyone else');
  assert.equal(may(4, ['auditor']), false, 'a reviewer, even its own');
  assert.equal(may(9, ['admin'], true), false, 'a posted voucher keeps its evidence');
  assert.equal(may(4, []), false, 'no grant, no rights');
});

test('a task\'s due day in words: overdue, today, a day to come, none; a closed task is never overdue', () => {
  assert.deepEqual(K.gaTaskDue({ status: 'open', due_on: '2026-11-19' }, '2026-11-20'), { text: 'Overdue · was due 19 Nov 2026', overdue: true, soon: false });
  assert.deepEqual(K.gaTaskDue({ status: 'open', due_on: '2026-11-20' }, '2026-11-20'), { text: 'Due today', overdue: false, soon: true });
  assert.deepEqual(K.gaTaskDue({ status: 'open', due_on: '2026-12-01' }, '2026-11-20'), { text: 'Due 01 Dec 2026', overdue: false, soon: false });
  assert.deepEqual(K.gaTaskDue({ status: 'open', due_on: null }, '2026-11-20'), { text: 'No due date', overdue: false, soon: false });
  assert.deepEqual(K.gaTaskDue({ status: 'done', due_on: '2026-11-01' }, '2026-11-20'), { text: 'Due 01 Nov 2026', overdue: false, soon: false });
});

// ── Documents ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('the files the books take, what each is served as, and which are drawn in the page', () => {
  assert.deepEqual(K.gaDocTypeOf('Invoice 0415.PDF'), { ext: 'pdf', mime: 'application/pdf' });
  assert.deepEqual(K.gaDocTypeOf('scan.jpeg'), { ext: 'jpeg', mime: 'image/jpeg' });
  assert.equal(K.gaDocTypeOf('rows.xlsx').mime, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  for (const bad of ['page.html', 'page.htm', 'logo.svg', 'run.js', 'tool.exe', 'noext', '', null, 'archive.zip', 'x.pdf.html']) {
    assert.equal(K.gaDocTypeOf(bad), null, String(bad));
  }
  assert.equal(K.gaDocPreview('application/pdf'), 'pdf');
  for (const m of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) assert.equal(K.gaDocPreview(m), 'image', m);
  for (const m of ['image/tiff', 'text/csv', 'image/svg+xml', 'text/html', null]) assert.equal(K.gaDocPreview(m), null, String(m));
  assert.equal(K.GA_DOC_MAX_BYTES, 15 * 1024 * 1024, 'the table\'s CHECK');
  assert.equal(K.gaDocProblem({ name: 'a.pdf', size: 10 }), '');
  assert.equal(K.gaDocProblem({ name: 'a.pdf', size: K.GA_DOC_MAX_BYTES }), '');
  assert.match(K.gaDocProblem({ name: 'a.pdf', size: K.GA_DOC_MAX_BYTES + 1 }), /larger than 15 MB/);
  assert.match(K.gaDocProblem({ name: 'a.pdf', size: 0 }), /empty/);
  assert.match(K.gaDocProblem({ name: 'a.svg', size: 10 }), /The books keep PDFs/);
  assert.match(K.gaDocProblem({}), /Choose a file/);
  assert.deepEqual([K.gaSizeText(980), K.gaSizeText(14540), K.gaSizeText(1468006), K.gaSizeText(-1)], ['980 B', '14.2 KB', '1.4 MB', '—']);
  assert.deepEqual(K.GA_DOC_KINDS.map(k => k.key).sort(), ['bank_statement', 'bill', 'contract', 'filing_ack', 'invoice', 'other', 'receipt', 'tally_export'],
    'the kinds ga_documents.kind takes');
  assert.match(K.GA_DOC_ACCEPT, /^\.pdf,/);
});

test('the server takes base64, the file\'s own name, and judges a PDF or picture by its bytes', () => {
  const pdf = Buffer.from('%PDF-1.7\n%demo');
  assert.ok(gaDecodeFile(pdf.toString('base64')).equals(pdf));
  assert.ok(gaDecodeFile(`data:application/pdf;base64,${pdf.toString('base64')}`).equals(pdf), 'a data: URL\'s prefix is allowed');
  assert.ok(gaDecodeFile(`${pdf.toString('base64').slice(0, 8)}\n${pdf.toString('base64').slice(8)}`).equals(pdf), 'line breaks are nothing');
  for (const bad of ['', null, 5, '###', 'abcde', {}]) assert.throws(() => gaDecodeFile(bad), refusal('content_base64'), String(bad));
  assert.throws(() => gaDecodeFile(Buffer.alloc(K.GA_DOC_MAX_BYTES + 1).toString('base64')), refusal('content_base64'));
  assert.equal(gaDecodeFile(Buffer.alloc(K.GA_DOC_MAX_BYTES).toString('base64')).length, K.GA_DOC_MAX_BYTES, '15 MB is allowed');

  assert.equal(gaCleanFileName('C:\\fakepath\\bill 0415.pdf'), 'bill 0415.pdf');
  assert.equal(gaCleanFileName('/tmp/a/b.png'), 'b.png');
  assert.equal(gaCleanFileName(' two  spaces\u0007.pdf '), 'two spaces.pdf');
  for (const bad of ['', '   ', 'C:\\dir\\', null, 5, `${'x'.repeat(252)}.pdf`]) assert.throws(() => gaCleanFileName(bad), refusal('file_name'), String(bad));

  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  assert.equal(gaSniffMime(pdf, 'a.pdf'), 'application/pdf');
  assert.equal(gaSniffMime(png, 'a.png'), 'image/png');
  assert.equal(gaSniffMime(png, 'scan.jpg'), 'image/png', 'what the bytes say wins');
  assert.equal(gaSniffMime(jpg, 'scan.jpeg'), 'image/jpeg');
  assert.equal(gaSniffMime(Buffer.from('GIF89a'), 'x.gif'), 'image/gif');
  assert.equal(gaSniffMime(Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'latin1'), 'x.webp'), 'image/webp');
  assert.equal(gaSniffMime(Buffer.from('a,b\n'), 'rows.csv'), 'text/csv', 'what no page draws goes by its name');
  assert.equal(gaSniffMime(pdf, 'note.txt'), 'text/plain', 'and is never drawn, whatever it holds');
  for (const [bytes, name] of [[Buffer.from('hello'), 'a.pdf'], [Buffer.from('hello'), 'a.png'], [pdf, 'a.svg'], [pdf, 'a.html'], [pdf, 'noext']]) {
    assert.throws(() => gaSniffMime(bytes, name), refusal('file_name'), name);
  }
});

// ── The edit log ───────────────────────────────────────────────────────────────────────────────────────────────────────────

test('a version compared field by field: lines by their number, tax rows by place, nothing is nothing, a stamp is no change', () => {
  const before = {
    number: null, status: 'draft', narration: 'rent', reference: null, total_paise: 150000, updated_at: '2027-01-10T10:00:00Z',
    lines: [
      { line_no: 1, ledger_id: 10, debit_paise: 150000, credit_paise: 0, narration: null, dims: { 4: 17 } },
      { line_no: 2, ledger_id: 11, debit_paise: 0, credit_paise: 150000, narration: null, dims: {} },
    ],
    taxes: [{ line_no: 1, tax_kind: 'gst', igst_paise: 100 }, { line_no: 1, tax_kind: 'gst', igst_paise: 200 }],
    roles: ['viewer'], document_ids: [],
  };
  const after = {
    ...before, narration: 'rent, January', total_paise: 200000, updated_at: '2027-01-11T10:00:00Z', reference: '',
    lines: [
      { line_no: 1, ledger_id: 10, debit_paise: 200000, credit_paise: 0, narration: null, dims: { 4: 18 } },
      { line_no: 2, ledger_id: 12, debit_paise: 0, credit_paise: 200000, narration: null, dims: {} },
    ],
    taxes: [{ line_no: 1, tax_kind: 'gst', igst_paise: 100 }, { line_no: 1, tax_kind: 'gst', igst_paise: 250 }],
    roles: ['viewer', 'approver'],
  };
  const { changes, total, truncated } = K.gaAuditDiff(before, after);
  const by = Object.fromEntries(changes.map(c => [c.path, c]));
  assert.deepEqual(Object.keys(by).sort(), ['lines[1].debit_paise', 'lines[1].dims.4', 'lines[2].credit_paise', 'lines[2].ledger_id', 'narration', 'reference', 'roles',
    'taxes[2].igst_paise', 'total_paise'].sort());
  assert.deepEqual([total, truncated], [9, false]);
  assert.deepEqual(by.narration, { path: 'narration', label: 'Narration', kind: 'changed', before: 'rent', after: 'rent, January', value_type: 'text' });
  assert.deepEqual([by['lines[1].debit_paise'].label, by['lines[1].debit_paise'].value_type, by['lines[1].debit_paise'].before], ['Line 1 · Debit', 'money', 150000]);
  assert.deepEqual([by['lines[2].ledger_id'].value_type, by['lines[2].ledger_id'].before, by['lines[2].ledger_id'].after], ['ledger', 11, 12]);
  assert.deepEqual([by['lines[1].dims.4'].value_type, by['lines[1].dims.4'].dimension_id, by['lines[1].dims.4'].label], ['dimension_value', 4, 'Line 1 · Dimension 4']);
  assert.equal(by['taxes[2].igst_paise'].label, 'Tax row 2 · IGST', 'two tax rows on one line are told apart by place');
  assert.deepEqual([by.roles.kind, by.roles.before, by.roles.after, by.roles.value_type], ['changed', ['viewer'], ['viewer', 'approver'], 'list'], 'a list of plain values is one value');
  assert.deepEqual([by.reference.kind, by.reference.after], ['added', ''], 'null to empty text is a change; null to nothing is not');
  assert.equal(changes.some(c => c.path.startsWith('updated_at')), false);
  assert.equal(changes.some(c => c.path.startsWith('document_ids')), false, 'an empty list is nothing');

  // a line put in the middle is that line, not every line after it; its number is its name, not a field of it; an amount of
  // nothing in a line that is new is not listed; a row's own id is the app's
  const inserted = K.gaAuditDiff({ id: 9, lines: [{ id: 1, line_no: 1, debit_paise: 5 }, { id: 2, line_no: 2, debit_paise: 6 }] },
    { id: 9, lines: [{ id: 1, line_no: 1, debit_paise: 5 }, { id: 2, line_no: 2, debit_paise: 6 }, { id: 3, line_no: 3, debit_paise: 7, credit_paise: 0 }] });
  assert.deepEqual(inserted.changes.map(c => [c.path, c.kind]), [['lines[3].debit_paise', 'added']]);
  assert.deepEqual(K.gaAuditDiff({ lines: [{ line_no: 1, credit_paise: 500 }] }, { lines: [{ line_no: 1, credit_paise: 0 }] }).changes.map(c => [c.path, c.before, c.after]),
    [['lines[1].credit_paise', 500, 0]], 'an amount that became nothing is a change');
  // a first version is all added, a last one all removed; nothing to nothing is no change
  assert.ok(K.gaAuditDiff(null, after).changes.every(c => c.kind === 'added'));
  assert.ok(K.gaAuditDiff(before, null).changes.every(c => c.kind === 'removed'));
  assert.deepEqual(K.gaAuditDiff(null, null), { changes: [], total: 0, truncated: false });
  assert.deepEqual(K.gaAuditDiff({ a: null, b: [], c: {} }, {}).changes, []);
  // a long record is cut, and says by how much
  const many = { lines: Array.from({ length: 500 }, (_, i) => ({ line_no: i + 1, debit_paise: i + 1, narration: `line ${i + 1}` })) };
  const cut = K.gaAuditDiff(null, many, { max: 50 });
  assert.deepEqual([cut.changes.length, cut.total, cut.truncated], [50, 1000, true]);
  assert.equal(K.gaAuditDiff(null, many).changes.length, 400, 'four hundred by default');
  // a grant's terms
  const grant = K.gaAuditDiff({ roles: ['viewer'] }, { roles: ['department_head'], scope: { dimension_values: [3, 5] }, expires_on: '2027-03-31', title: 'External CA' });
  const g = Object.fromEntries(grant.changes.map(c => [c.path, c]));
  assert.deepEqual([g['scope.dimension_values'].value_type, g['scope.dimension_values'].label], ['dimension_values', 'Limited to · Departments']);
  assert.deepEqual([g.expires_on.value_type, g.expires_on.label, g.title.label], ['date', 'Access until', 'Title']);
});

test('a change in words: its field, its two sides with the names the server sent, and the ids it names', () => {
  const names = { ledgers: { 12: 'Postage' }, dimensions: { 4: 'Department' }, dimension_values: { 17: 'Printing', 18: 'Admin' } };
  assert.equal(K.gaDiffValueText(150000, 'money'), '₹1,500.00');
  assert.equal(K.gaDiffValueText(12, 'ledger', names), 'Postage');
  assert.equal(K.gaDiffValueText(99, 'ledger', names), 'Ledger #99');
  assert.equal(K.gaDiffValueText(17, 'dimension_value', names), 'Printing');
  assert.equal(K.gaDiffValueText([17, 18, 3], 'dimension_values', names), 'Printing, Admin, #3');
  assert.equal(K.gaDiffValueText('2027-03-31', 'date'), '31 Mar 2027');
  assert.deepEqual([K.gaDiffValueText(true, 'bool'), K.gaDiffValueText(false, 'bool')], ['Yes', 'No']);
  assert.equal(K.gaDiffValueText(['viewer', 'approver'], 'list'), 'viewer, approver');
  assert.equal(K.gaDiffValueText('2027-01-10T10:20:30.000Z', 'text'), '2027-01-10 10:20');
  for (const nothing of [null, undefined, '']) assert.equal(K.gaDiffValueText(nothing, 'text'), '—');
  assert.equal(K.gaChangeLabel({ label: 'Line 1 · Dimension 4', value_type: 'dimension_value', dimension_id: 4 }, names), 'Line 1 · Department');
  assert.equal(K.gaChangeLabel({ label: 'Line 1 · Dimension 9', value_type: 'dimension_value', dimension_id: 9 }, names), 'Line 1 · Dimension 9');
  assert.deepEqual(K.gaDiffRefs([
    { value_type: 'ledger', before: 11, after: 12 }, { value_type: 'dimension_value', dimension_id: 4, before: 17, after: 18 },
    { value_type: 'dimension_values', before: null, after: [3, 5] }, { value_type: 'money', before: 1, after: 2 },
  ]), { ledgers: [11, 12], dimensions: [4], dimension_values: [17, 18, 3, 5] });
  assert.equal(K.gaDiffLabel('scope.dimension_values'), 'Limited to · Departments');
  assert.equal(K.gaDiffLabel('some_new_field_paise'), 'Some new field');
  assert.equal(K.gaHistoryAction('task', 'done'), 'Task done');
  assert.equal(K.gaHistoryAction('budget', 'approve'), 'Approved');
  assert.equal(K.gaHistoryAction('mystery', 'went_sideways'), 'Went sideways');
  assert.equal(K.gaHistoryAction('constructor', 'toString'), 'ToString');
});

// ── The terms of a grant ────────────────────────────────────────────────────────────────────────────────────────────────────

test('a grant\'s terms: only what the body says, in the shape kept; null is none; anything else names its field', () => {
  assert.deepEqual(K.gaTermsChange({}), { ok: true, terms: {} }, 'nothing said, nothing changed');
  assert.deepEqual(K.gaTermsChange({ roles: ['viewer'] }), { ok: true, terms: {} });
  assert.deepEqual(K.gaTermsChange({ scope: { dimension_values: [5, '3', 5] } }).terms, { scope: { dimension_values: [3, 5] } });
  assert.deepEqual(K.gaTermsChange({ scope: { dimension_values: [] } }).terms, { scope: {} }, 'no values is the whole book');
  assert.deepEqual(K.gaTermsChange({ scope: null }).terms, { scope: {} });
  assert.deepEqual(K.gaTermsChange({ scope: {} }).terms, { scope: {} });
  assert.deepEqual(K.gaTermsChange({ expires_on: '2027-03-31' }).terms, { expires_on: '2027-03-31' });
  assert.deepEqual(K.gaTermsChange({ expires_on: null }).terms, { expires_on: null });
  assert.deepEqual(K.gaTermsChange({ expires_on: '' }).terms, { expires_on: null });
  assert.deepEqual(K.gaTermsChange({ title: '  External   CA ' }).terms, { title: 'External CA' });
  assert.deepEqual(K.gaTermsChange({ title: '   ' }).terms, { title: null });
  assert.deepEqual(K.gaTermsChange({ title: null }).terms, { title: null });
  for (const [body, field] of [
    [{ scope: [] }, 'scope'], [{ scope: 'all' }, 'scope'], [{ scope: 5 }, 'scope'], [{ scope: { dimension_values: 'x' } }, 'scope'],
    [{ scope: { dimension_values: [0] } }, 'scope'], [{ scope: { dimension_values: [1.5] } }, 'scope'], [{ scope: { dimension_values: [null] } }, 'scope'],
    [{ scope: { other: [] } }, 'scope'], [{ scope: { dimension_values: Array.from({ length: 201 }, (_, i) => i + 1) } }, 'scope'],
    [{ expires_on: '2027-02-30' }, 'expires_on'], [{ expires_on: 20270101 }, 'expires_on'], [{ expires_on: '31/03/2027' }, 'expires_on'],
    [{ title: 5 }, 'title'], [{ title: 'x'.repeat(61) }, 'title'], [{ title: 'a\u0000b' }, 'title'], [{ title: ['CA'] }, 'title'],
  ]) {
    const out = K.gaTermsChange(body);
    assert.equal(out.ok, false, JSON.stringify(body));
    assert.equal(out.field, field, JSON.stringify(body));
    assert.ok(out.message.length > 10);
  }
  // a last day being set must be today or later; the one the grant already holds stays, even past
  assert.equal(K.gaTermsPastProblem({ expires_on: '2026-11-19' }, null, '2026-11-20'), "The last day of access can't be in the past. To take the access away now, revoke it.");
  assert.equal(K.gaTermsPastProblem({ expires_on: '2026-11-20' }, null, '2026-11-20'), '', 'today is a last day');
  assert.equal(K.gaTermsPastProblem({ expires_on: '2026-11-19' }, { expires_on: '2026-11-19' }, '2026-11-20'), '', 'kept as it was');
  assert.equal(K.gaTermsPastProblem({ expires_on: null }, { expires_on: '2026-11-19' }, '2026-11-20'), '');
});

test('who runs a book: the admin capability, for the whole book, with no last day; a lapsed grant is no grant', () => {
  assert.equal(K.gaRunsTheBook({ roles: ['admin'] }), true);
  assert.equal(K.gaRunsTheBook({ roles: ['owner', 'approver'] }), true, 'an owner administers');
  assert.equal(K.gaRunsTheBook({ roles: ['approver'] }), false);
  assert.equal(K.gaRunsTheBook({ roles: ['admin'], scope: { dimension_values: [3] } }), false, 'limited');
  assert.equal(K.gaRunsTheBook({ roles: ['admin'], scope: {} }), true);
  assert.equal(K.gaRunsTheBook({ roles: ['admin'], expires_on: '2099-01-01' }), false, 'with a last day');
  assert.equal(K.gaGrantLapsed({ expires_on: '2026-11-19' }, '2026-11-20'), true);
  assert.equal(K.gaGrantLapsed({ expires_on: '2026-11-20' }, '2026-11-20'), false, 'its last day is still a day of access');
  assert.equal(K.gaGrantLapsed({}, '2026-11-20'), false);
});

test('the Access form: it starts from the stored terms, and always sends all three as it shows them, never can_export', () => {
  assert.deepEqual(K.gaTermsOf(null), { scopeIds: [], expiresOn: '', title: '' });
  assert.deepEqual(K.gaTermsOf({ scope: { dimension_values: [5, 3] }, expires_on: '2027-03-31', title: 'External CA' }),
    { scopeIds: [3, 5], expiresOn: '2027-03-31', title: 'External CA' });
  const grants = [{ user_id: 2, book_id: 1, title: 'External CA' }, { user_id: 2, book_id: 3 }];
  assert.equal(K.gaTermsFormOf(grants, 2, 1).title, 'External CA');
  assert.equal(K.gaTermsFormOf(grants, '2', '3').title, '');
  assert.deepEqual(K.gaTermsFormOf(grants, 9, 1), { scopeIds: [], expiresOn: '', title: '' });
  assert.deepEqual(K.gaTermsBody({ scopeIds: [5, 3], expiresOn: '2027-03-31', title: ' External CA ' }),
    { scope: { dimension_values: [3, 5] }, expires_on: '2027-03-31', title: 'External CA' });
  const none = K.gaTermsBody({});
  assert.deepEqual(none, { scope: {}, expires_on: null, title: null });
  assert.deepEqual(Object.keys(none).sort(), ['expires_on', 'scope', 'title'], 'all three, and nothing of export');
  assert.equal(K.gaTermsBody({ expiresOn: 'soon' }).expires_on, null);
  // what the form says beside the departments
  assert.equal(K.gaScopeNote(['accountant'], []), '');
  assert.match(K.gaScopeNote(['accountant'], [3]), /cannot enter, approve or administer/);
  assert.match(K.gaScopeNote(['department_head'], [3]), /only the vouchers and budgets tagged with these departments/);
  // the presets are real roles
  for (const p of K.GA_GRANT_PRESETS) for (const role of p.roles) assert.ok(GA_ROLES.includes(role), `${p.key}: ${role}`);
  assert.deepEqual(K.GA_GRANT_PRESETS.map(p => [p.key, p.roles.join()]), [['ca_reader', 'auditor'], ['ca_advisor', 'advisor'], ['dept_head', 'department_head']]);
});

test('the chips beside a grant on the list: its title, its last day or that it lapsed, its departments by name', () => {
  assert.deepEqual(K.gaGrantChips({ roles: ['viewer'] }, '2026-11-20'), []);
  assert.deepEqual(K.gaGrantChips({ title: 'External CA', expires_on: '2027-03-31' }, '2026-11-20').map(c => [c.tone, c.text]),
    [['info', 'External CA'], ['amber', 'Until 31 Mar 2027']]);
  assert.deepEqual(K.gaGrantChips({ expires_on: '2026-11-01' }, '2026-11-20').map(c => [c.tone, c.text]), [['bad', 'Lapsed 01 Nov 2026']]);
  assert.deepEqual(K.gaGrantChips({ scope: { dimension_values: [3] } }, '2026-11-20', { 3: 'Printing' }).map(c => c.text), ['Only Printing']);
  const two = K.gaGrantChips({ scope: { dimension_values: [3, 5] } }, '2026-11-20', { 3: 'Printing', 5: 'Admin' });
  assert.deepEqual([two[0].text, two[0].title], ['Only 2 departments', 'Printing, Admin']);
});

// ── Sharing, My work, time ──────────────────────────────────────────────────────────────────────────────────────────────

test('a share carries the record, its book and the address, and opens the person\'s own mail or WhatsApp', () => {
  const title = K.gaShareTitle({ label: 'CI-PU-2627-0003', entity: 'voucher', bookName: 'Colour Impressions' });
  assert.equal(title, 'CI-PU-2627-0003 · Colour Impressions · General Accounting');
  assert.equal(K.gaShareTitle({ entity: 'bill' }), 'Bill · General Accounting');
  const url = 'http://localhost:5941/general-accounting/vouchers/12';
  assert.equal(gaMailtoUrl(title, url), `mailto:?subject=${encodeURIComponent(title)}&body=${encodeURIComponent(`${title} — ${url}`)}`);
  assert.equal(gaWhatsAppUrl(title, url), `https://wa.me/?text=${encodeURIComponent(`${title} — ${url}`)}`);
});

test('My work\'s figures, and days and times in words', () => {
  const data = {
    tasks: [{ status: 'open', due_on: '2026-11-01' }, { status: 'open', due_on: null }, { status: 'open', due_on: '2026-12-01' }],
    approvals: [{}], rejected: [{}, {}], comments: [{}],
    compliance: [{ due_on: '2026-12-01' }, { due_on: '2027-06-01' }],
  };
  assert.deepEqual(K.gaMyWorkCounts(data, '2026-11-20'), { tasks: 3, overdue: 1, approvals: 1, rejected: 2, compliance: 1, comments: 1 });
  assert.deepEqual(K.gaMyWorkCounts(null, '2026-11-20'), { tasks: 0, overdue: 0, approvals: 0, rejected: 0, compliance: 0, comments: 0 });
  assert.equal(K.gaAddDaysText('2026-11-20', 30), '2026-12-20');
  assert.equal(K.gaAddDaysText('2027-01-31', 1), '2027-02-01');
  assert.equal(K.gaAddDaysText('2026-11-20', -20), '2026-10-31');
  assert.equal(K.gaAddDaysText('nope', 1), null);
  const now = new Date('2026-11-20T12:00:00Z');
  assert.equal(K.gaAgoText('2026-11-20T11:59:40Z', now), 'just now');
  assert.equal(K.gaAgoText('2026-11-20T11:15:00Z', now), '45 min ago');
  assert.equal(K.gaAgoText('2026-11-20T07:00:00Z', now), '5 h ago');
  assert.match(K.gaAgoText('2026-11-10T07:00:00Z', now), /^1[01] Nov 2026$/);
  assert.equal(K.gaAgoText(null, now), '');
});

// ── Source pins ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

test('the routes: written at column 0, each finding its record and asking who may BEFORE its transaction, each ending in gaMapDbError', () => {
  const src = code('./routes/ga-collab.js');
  const blocks = src.split(/^(?=r\.(?:get|post|put|patch|delete)\()/m).filter(b => b.startsWith('r.'));
  assert.equal(blocks.length, 16, 'the sixteen routes');
  for (const block of blocks) {
    const head = block.split('\n')[0];
    assert.match(head, /^r\.(get|post|put|patch|delete)\('\/general-accounting\//, head);
    assert.match(block, /\} catch \(e\) \{ next\(gaMapDbError\(e\)\); \}/, head);
    assert.doesNotMatch(block, /next\(e\)/, head);
    const opens = block.indexOf('tx(');
    if (opens >= 0) {
      const gate = Math.max(block.lastIndexOf('gaRecordOf(', opens), block.lastIndexOf('gaRequire(', opens), block.lastIndexOf('gaRecordRight(', opens),
        block.lastIndexOf('gaTaskBookOf(', opens));
      assert.ok(gate >= 0 && gate < opens, `${head}: who may is asked before the transaction`);
    }
  }
  // the notify-categories scan reads every route file for `kind:`; a document's kind is the module's word, never a literal here
  assert.doesNotMatch(src, /\bkind:\s*'/);
  // every write that changes something is the collaborators' who are not reviewers
  for (const head of ["r.post('/general-accounting/documents'", "r.post('/general-accounting/documents/:id/links'", "r.delete('/general-accounting/documents/:id/links/:linkId'"]) {
    const block = blocks.find(b => b.startsWith(head));
    assert.match(block, /gaRecordRight\(req, record, 'collaborate', \{ change: true \}\)/, head);
  }
  assert.match(blocks.find(b => b.startsWith("r.post('/general-accounting/tasks'")), /gaRequire\(req, 'assign', bookId, \{ scoped: 'allow' \}\)/);
  assert.match(blocks.find(b => b.startsWith("r.get('/general-accounting/access/scope-choices'")), /gaBookIdsFor\(req, 'admin'\)[\s\S]*throw gaError\(403, 'GA_FORBIDDEN'\)/);
});

test('the writes use the transaction\'s qc and oc and nothing else, audit what they change, and the task bell is ga_task', () => {
  const src = code('./ga-collab.js');
  const decl = name => {
    const at = src.search(new RegExp(`^export async function ${name}\\(|^async function ${name}\\(`, 'm'));
    assert.ok(at >= 0, name);
    const next = src.slice(at + 10).search(/^(?:export )?(?:async )?function |^const \w+ = /m);
    return src.slice(at, next < 0 ? undefined : at + 10 + next);
  };
  for (const name of ['gaAddComment', 'gaCreateTask', 'gaCloseTask', 'gaUploadDocument', 'gaLinkDocument', 'gaUnlinkDocument', 'gaAuditDownload', 'gaLinkIn', 'gaSeedCollabDemo']) {
    assert.doesNotMatch(decl(name), /(?<![\w.])(?:q|one)\(/, `${name} never asks the pool`);
  }
  for (const [name, entity, action] of [['gaAddComment', 'comment', 'create'], ['gaCreateTask', 'task', 'create'], ['gaUploadDocument', 'document', 'upload'],
    ['gaLinkIn', 'document', 'link'], ['gaUnlinkDocument', 'document', 'unlink'], ['gaAuditDownload', 'document', 'download']]) {
    assert.match(decl(name), new RegExp(`entity: '${entity}'[^}]*action: '${action}'`), `${name} audits ${entity} / ${action}`);
  }
  assert.match(decl('gaCloseTask'), /action: status === 'done' \? 'done' : 'cancel'/);
  assert.match(decl('gaCreateTask'), /kind: 'ga_task', title: 'General Accounting task for you'[\s\S]*link: `\/general-accounting\/my-work\?task=\$\{task\.id\}`/);
  assert.match(decl('gaCloseTask'), /UPDATE notifications SET read_at = now\(\) WHERE kind = 'ga_task'/, 'closing a task answers its bell');
  assert.match(decl('gaUploadDocument'), /'reviewed'/, 'an attachment never waits in the inbox');
  // the reads that decide who may see a record go through the pool, before any transaction
  assert.match(decl('gaRecordOf'), /gaRecordRows\(q, entity, \[id\]\)/);
});

test('the screens: RecordPanel keeps its props and lives in the shell\'s drawer; client code keeps the ERP\'s browser rules', () => {
  const panel = code('../../client/src/components/general-accounting/RecordPanel.jsx');
  assert.match(panel, /^export default function RecordPanel\(\{ book, entity, entityId \}\) \{/m);
  assert.match(panel, /<RecordDrawer open=\{tab != null\}/);
  const drawer = code('../../client/src/components/general-accounting/collab/RecordDrawer.jsx');
  assert.match(drawer, /import Drawer from '\.\.\/shell\/Drawer\.jsx';/);
  assert.match(drawer, /<Drawer open onClose=\{onClose\} width="lg"/);
  assert.doesNotMatch(drawer, /layer="nested"/, 'the share menu (ActionMenu, z-50) must open over the drawer, not under it');
  assert.match(drawer, /\{ key: 'Alt\+Q', label: 'History'/, 'Tally\'s Edit log key');
  assert.match(drawer, /gaMailtoUrl|gaWhatsAppUrl/);
  const work = code('../../client/src/pages/general-accounting/MyWork.jsx');
  assert.match(work, /^export default function MyWork\(\{ me, book \}\) \{/m);
  assert.match(work, /api\.get\(url\)/);
  assert.match(work, /'\/general-accounting\/my-work'/);
  for (const f of ['components/general-accounting/RecordPanel.jsx', 'components/general-accounting/collab/RecordDrawer.jsx', 'components/general-accounting/collab/DocumentsTab.jsx',
    'components/general-accounting/collab/HistoryTab.jsx', 'components/general-accounting/collab/useRecordPanel.js', 'pages/general-accounting/MyWork.jsx',
    'components/general-accounting/GeneralAccountingAccess.jsx', 'lib/general-accounting/collab.js']) {
    const src = code(`../../client/src/${f}`);
    assert.doesNotMatch(src, /Object\.hasOwn\s*\(/, `${f}: the browser baseline`);
    assert.doesNotMatch(src, /\.at\(/, `${f}: list[list.length - 1]`);
    assert.doesNotMatch(src, /\b(?:localStorage|sessionStorage)\b/, `${f}: storage goes through safeStorage`);
    assert.doesNotMatch(src, /createPortal|\bfixed\s+inset/, `${f}: overlays are the shared Drawer, Modal and ActionMenu`);
  }
  const lib = readFileSync(new URL('../../client/src/lib/general-accounting/collab.js', import.meta.url), 'utf8');
  assert.deepEqual([...lib.matchAll(/^import [^;]* from '([^']+)';/gm)].map(m => m[1]).sort(), ['./caps.js', './fy.js', './money.js']);
});

test('the migration: this slice\'s guards and indexes, idempotent, and nothing outside General Accounting', () => {
  const sql = readFileSync(new URL('../../supabase/migrations/20261120137000_ga_collab.sql', import.meta.url), 'utf8');
  assert.match(sql, /^-- GENERAL ACCOUNTING — Collaboration and access/);
  assert.match(sql, /set local lock_timeout = '1s';/);
  assert.match(sql, /Mirrored locally by server\/src\/db\.js init\(\)/);
  assert.match(sql, /NOT applied to any remote database/);
  assert.doesNotMatch(sql, /drop trigger|CREATE TABLE|ALTER TABLE/i, 'no table or column of its own, and nothing dropped');
  assert.doesNotMatch(sql, /CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/i);
  const indexed = [...sql.matchAll(/INDEX IF NOT EXISTS \w+ ON (\w+)/g)].map(m => m[1]);
  assert.deepEqual(indexed, ['ga_comments', 'ga_comments', 'ga_tasks', 'ga_documents', 'ga_compliance_items']);
  assert.match(sql, /create or replace function ga_link_guard\(\)/);
  assert.match(sql, /create or replace trigger ga_link_guard before update or delete on ga_links\s+for each row execute function ga_link_guard\(\);/);
  assert.match(sql, /create or replace function ga_document_guard\(\)/);
  assert.match(sql, /create or replace trigger ga_document_guard before update of content, sha256, size_bytes on ga_documents/);
  for (const detail of ['GA_LINK_MOVE', 'GA_POSTED_IMMUTABLE', 'GA_DOCUMENT_FIXED']) assert.match(sql, new RegExp(`detail = '${detail}'`), detail);
  assert.equal((sql.match(/set search_path = ''/g) || []).length, 2, 'each function pins its search path');
});
