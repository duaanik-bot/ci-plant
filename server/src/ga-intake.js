// General Accounting — the document inbox (design 2026-11-20 §8.8; master design rows A "Assisted entry", B56, C11): bills, invoices,
// receipts and statements uploaded for entry, read on the person's own computer (pdf.js text, Tesseract OCR — the browser does it:
// components/general-accounting/intake/extract.js, lib/general-accounting/intake.js), reviewed, and made into a DRAFT voucher. The
// inbox never posts: the draft goes the normal way (submit, approval, post), and automatic posting is a policy of Integrations.
//
//   upload      POST …/intake/documents: the file kept in ga_documents (15 MB at most, its bytes checked against its name, once per
//               book: the same bytes again are the document already there, said as a duplicate), status 'new'
//   extraction  PUT …/intake/documents/:id/extraction: what the browser read, each field with its confidence and source (page and line),
//               kept in ga_documents.extracted; status 'extracted'
//   duplicates  the same file; the same party GSTIN and invoice number (in another document, or on a voucher's reference or bill ref);
//               the same amount, date and party: listed with every view, and asked about again before a draft is made
//   draft       POST …/intake/documents/:id/draft: the reviewed values made into a purchase bill (a supplier's invoice or an expense
//               bill) or a receipt through the receivables and payables slice's own builder (ga-arap.js gaArapCreateEntry: its GST rule
//               lookup, its tax rows as the Compliance slice reads them, TDS, round-off, the bill-wise part), then the document linked to
//               the draft (ga_links) and kept on it (voucher_id); status 'reviewed'. A document with a live draft or voucher answers that
//               one; it never makes a second.
//   reject      POST …/intake/documents/:id/reject (a reason), and restore: a document that is not to be entered.
// A bank statement is not made into a voucher here: Banking imports it (its statement screen), and the inbox links there.
//
// Writes take the transaction's qc / oc, reads go through the pool; every write is audited (entity 'document').

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { q, one } from './db.js';
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import { gaIdOf, gaOptionalText } from './ga-masters.js';
import { gaCleanFileName, gaDecodeFile, gaSniffMime } from './ga-collab.js';
import { gaArapCreateEntry, gaArapPreview } from './ga-arap.js';
import { GA_IN_STATES, gaGstinProblem, gaStateOfGstin, gaTaxId } from './ga-tax-in.js';
import { gaRequire } from './ga-access.js';
import { gaIsValidDate } from '../../client/src/lib/general-accounting/fy.js';
import { GA_MAX_PAISE, gaFormatINR, gaFromPaise, gaToPaise } from '../../client/src/lib/general-accounting/money.js';
import {
  GA_INTAKE_FIELDS, gaIntakeConfidence, gaIntakeInvoiceKey, gaIntakeLinesFromItems, gaIntakeRead,
} from '../../client/src/lib/general-accounting/intake.js';

export const GA_INTAKE_KINDS = Object.freeze(['invoice', 'bill', 'receipt', 'bank_statement', 'other']);
const GA_INTAKE_READABLE = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const GA_STATEMENT_TYPES = ['application/pdf', 'text/csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.ms-excel'];
const GA_ENGINES = Object.freeze({ pdf_text: 'pdf.js text layer (this computer)', ocr: 'Tesseract OCR (this computer)', manual: 'typed by a person' });
const GA_DOC_COLS = `id, book_id, kind, file_name, mime, size_bytes, sha256, status, extracted, extraction_engine, duplicate_of_id, voucher_id, notes,
  uploaded_by_id, uploaded_by, uploaded_at`;
const GA_DOC_LOCK = 764137;     // ga-collab.js's: one file per book, whoever uploads it
const GA_SNIPPET_MAX = 300;

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});
const gaMissing = () => gaError(404, 'GA_NOT_FOUND');
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const inr = p => gaFormatINR(p);

function gaWho(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!Number.isSafeInteger(actor?.id) || !name) throw new Error('An inbox write needs to know who is acting: pass { id, name, roles }');
  return { id: actor.id, name };
}

// A document as the inbox says it (never its bytes).
export function gaIntakeDocOut(d) {
  const x = isObject(d.extracted) ? d.extracted : {};
  return {
    id: d.id, book_id: d.book_id, kind: d.kind, file_name: d.file_name, mime: d.mime, size_bytes: d.size_bytes, sha256: d.sha256,
    status: d.status, duplicate_of_id: d.duplicate_of_id, voucher_id: d.voucher_id, notes: d.notes,
    uploaded_by_id: d.uploaded_by_id, uploaded_by: d.uploaded_by, uploaded_at: d.uploaded_at,
    extraction_engine: d.extraction_engine,
    extracted: x.fields ? { engine: x.engine ?? null, pages: x.pages ?? null, text_chars: x.text_chars ?? null, fields: x.fields, warnings: x.warnings ?? [],
      read_at: x.read_at ?? null, read_by: x.read_by ?? null } : null,
    review: x.review ?? null,
    from_inbox: x.origin === 'inbox',
  };
}

// The document a route names, and its book, when the caller may do `cap` in that book: 404 for one that is not there and for one in a
// book the caller cannot see (the same answer), 403 for a book it sees but may not do this in.
export async function gaIntakeDocumentOf(req, value, cap = 'view') {
  const id = gaIdOf(value);
  const row = id == null ? null : await one('SELECT book_id FROM ga_documents WHERE id = $1', [id]);
  if (!row) throw gaMissing();
  try { await gaRequire(req, 'view', row.book_id); } catch (e) { if (e?.status === 403) throw gaMissing(); throw e; }
  const grant = await gaRequire(req, cap, row.book_id);
  return { id, bookId: row.book_id, grant };
}

// ── Upload ───────────────────────────────────────────────────────────────────────────────────

// Keep an uploaded file for entry (POST /general-accounting/intake/documents): { book_id, kind, file_name, content_base64, sha256?,
// notes }. Its bytes are checked against its name (ga-collab.js gaSniffMime): a bill, an invoice or a receipt is a PDF or a picture; a
// bank statement a PDF, CSV or Excel file. The same bytes already kept in the book (and not archived) are that document: answered as it
// is, with existing: true and the sentence saying where it is, never a second copy. A SHA-256 the browser worked out, when sent, must
// be the file's (the file changed on the way otherwise). Audited as document / upload, never the bytes.
export async function gaIntakeUpload(qc, oc, input, actor) {
  const by = gaWho(actor);
  const body = isObject(input) ? input : {};
  const bookId = gaIdOf(body.book_id);
  if (bookId == null) throw gaBad('Say which book this document is for.', 'book_id');
  const kind = body.kind == null || body.kind === '' ? 'bill' : body.kind;
  if (!GA_INTAKE_KINDS.includes(kind)) throw gaBad(`A document for the inbox is one of: ${GA_INTAKE_KINDS.join(', ')}.`, 'kind');
  const fileName = gaCleanFileName(body.file_name);
  const bytes = gaDecodeFile(body.content_base64);
  const mime = gaSniffMime(bytes, fileName);
  const allowed = kind === 'bank_statement' ? [...GA_INTAKE_READABLE, ...GA_STATEMENT_TYPES] : GA_INTAKE_READABLE;
  if (!allowed.includes(mime)) {
    throw gaBad(kind === 'bank_statement' ? 'A bank statement is a PDF, a CSV or an Excel file.'
      : 'The inbox reads PDFs and pictures (PNG, JPEG, WebP, GIF). Attach other files to a record instead.', 'file_name');
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (body.sha256 != null && (typeof body.sha256 !== 'string' || body.sha256.toLowerCase() !== sha256)) {
    throw gaBad("The file changed on its way: what arrived is not what was chosen. Send it again.", 'sha256');
  }
  const notes = gaOptionalText(body.notes, 'notes', 2000);

  await oc('SELECT pg_advisory_xact_lock($1, hashtext($2))', [GA_DOC_LOCK, `document:${bookId}:${sha256}`]);
  const same = await oc(`SELECT ${GA_DOC_COLS} FROM ga_documents WHERE book_id = $1 AND sha256 = $2 AND status <> 'archived' ORDER BY id LIMIT 1`, [bookId, sha256]);
  if (same) {
    const where = same.voucher_id
      ? ` and a draft or voucher was made from it (#${same.voucher_id})`
      : (await qc("SELECT entity, entity_id FROM ga_links WHERE document_id = $1 ORDER BY id LIMIT 1", [same.id]))
        .map(l => ` and it is attached to ${l.entity} #${l.entity_id}`)[0] ?? '';
    return {
      document: gaIntakeDocOut(same), existing: true,
      warnings: [`This file is already in the books as ${same.file_name}, uploaded by ${same.uploaded_by ?? 'someone'}${where}. Nothing new was kept.`],
    };
  }
  const archived = await oc(`SELECT id FROM ga_documents WHERE book_id = $1 AND sha256 = $2 ORDER BY id LIMIT 1`, [bookId, sha256]);
  const doc = await oc(
    `INSERT INTO ga_documents (book_id, kind, file_name, mime, size_bytes, sha256, content, status, extracted, duplicate_of_id, notes,
                               uploaded_by_id, uploaded_by, created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'new', $8::jsonb, $9, $10, $11, $12, $11, $12) RETURNING ${GA_DOC_COLS}`,
    [bookId, kind, fileName, mime, bytes.length, sha256, bytes, JSON.stringify({ origin: 'inbox' }), archived?.id ?? null, notes, by.id, by.name]);
  await gaAudit(qc, {
    bookId, entity: 'document', entityId: doc.id, action: 'upload', userId: by.id, userName: by.name,
    after: { file_name: doc.file_name, kind: doc.kind, mime: doc.mime, size_bytes: doc.size_bytes, sha256: doc.sha256, via: 'inbox' },
  });
  return { document: gaIntakeDocOut(doc), existing: false, warnings: archived ? ['The same file was uploaded before and archived: this is a new copy of it.'] : [] };
}

// ── Extraction ───────────────────────────────────────────────────────────────────────────────

// One field of what the browser read, checked: { value, confidence 0..1, page, snippet, how }. The value is the field's kind (an
// amount whole paise, a date YYYY-MM-DD, a GSTIN that checks, an HSN of 4 to 8 digits, a rate, a state code); a GSTIN that does not
// check is kept with confidence 0 and the sentence why, so a person sees what was read.
function gaCleanField(field, raw, at) {
  if (raw == null) return null;
  if (!isObject(raw)) throw gaBad(`${at} is { value, confidence, page, snippet }.`, at);
  const confidence = raw.confidence == null ? null : Number(raw.confidence);
  if (confidence != null && !(confidence >= 0 && confidence <= 1)) throw gaBad(`${at}.confidence is between 0 and 1.`, `${at}.confidence`);
  const page = raw.page == null ? null : gaIdOf(raw.page);
  if (raw.page != null && page == null) throw gaBad(`${at}.page is a page number.`, `${at}.page`);
  const snippet = raw.snippet == null ? null : gaOptionalText(String(raw.snippet).slice(0, GA_SNIPPET_MAX), `${at}.snippet`, GA_SNIPPET_MAX);
  const how = raw.how == null ? null : gaOptionalText(String(raw.how).slice(0, 100), `${at}.how`, 100);
  let value = raw.value;
  let note = null;
  switch (field.kind) {
    case 'paise':
      if (!Number.isSafeInteger(value) || value < 0 || value >= GA_MAX_PAISE) throw gaError(400, 'GA_BAD_AMOUNT', `${at}: an amount is whole paise.`, { field: at });
      break;
    case 'date':
      if (typeof value !== 'string' || !gaIsValidDate(value)) throw gaError(400, 'GA_BAD_DATE', `${at} isn't a date written YYYY-MM-DD.`, { field: at });
      break;
    case 'gstin': {
      value = gaTaxId(String(value ?? ''));
      const problem = gaGstinProblem(value);
      if (problem) note = problem;
      break;
    }
    case 'hsn':
      value = String(value ?? '').replace(/\s/g, '');
      if (!/^[0-9]{4,8}$/.test(value)) throw gaBad(`${at} is an HSN or SAC code of 4 to 8 digits.`, at);
      break;
    case 'rate':
      if (typeof value !== 'number' || !(value >= 0 && value <= 100)) throw gaBad(`${at} is a percentage.`, at);
      break;
    case 'state':
      if (typeof value !== 'string' || !Object.prototype.hasOwnProperty.call(GA_IN_STATES, value)) throw gaBad(`${at} is a GST state code.`, at);
      break;
    default:
      value = gaOptionalText(typeof value === 'number' ? String(value) : value, at, 255);
      if (!value) return null;
  }
  return { value, confidence: note ? 0 : (confidence == null ? null : Math.round(confidence * 100) / 100), page, snippet, how, ...(note ? { note } : {}) };
}

// Keep what the browser read from a document (PUT …/extraction): { engine: 'pdf_text' | 'ocr' | 'manual', pages, text_chars,
// fields: { <key>: field | null }, warnings: [sentence] }. A new document becomes 'extracted'; one reviewed or drafted keeps its status
// (its draft stands). A rejected or archived document is not read again: restore it first. Audited as document / extract.
export async function gaIntakeSaveExtraction(qc, oc, id, input, actor) {
  const by = gaWho(actor);
  const body = isObject(input) ? input : {};
  if (!Object.prototype.hasOwnProperty.call(GA_ENGINES, body.engine)) throw gaBad(`The reader is one of: ${Object.keys(GA_ENGINES).join(', ')}.`, 'engine');
  if (!isObject(body.fields)) throw gaBad('Send the fields read, as an object.', 'fields');
  const fields = {};
  for (const f of GA_INTAKE_FIELDS) fields[f.key] = gaCleanField(f, body.fields[f.key], `fields.${f.key}`);
  const unknown = Object.keys(body.fields).filter(k => !GA_INTAKE_FIELDS.some(f => f.key === k));
  if (unknown.length) throw gaBad(`The inbox reads ${GA_INTAKE_FIELDS.map(f => f.key).join(', ')}; ${unknown.join(', ')} is not one of them.`, 'fields');
  const pages = body.pages == null ? null : gaIdOf(body.pages);
  const textChars = Number.isSafeInteger(body.text_chars) && body.text_chars >= 0 ? body.text_chars : null;
  const warnings = Array.isArray(body.warnings) ? body.warnings.slice(0, 20).map(w => String(w).slice(0, 300)) : [];

  const doc = await oc(`SELECT ${GA_DOC_COLS} FROM ga_documents WHERE id = $1 FOR UPDATE`, [id]);
  if (!doc) throw gaMissing();
  if (doc.status === 'rejected' || doc.status === 'archived') throw gaError(409, 'GA_BAD_INPUT', `This document is ${doc.status}: restore it before it is read again.`);
  const was = isObject(doc.extracted) ? doc.extracted : {};
  const extracted = {
    ...was, origin: was.origin ?? 'inbox', engine: body.engine, pages, text_chars: textChars, fields, warnings,
    read_at: new Date().toISOString(), read_by: by.name, read_by_id: by.id,
  };
  const status = doc.status === 'new' ? 'extracted' : doc.status;
  const after = await oc(
    `UPDATE ga_documents SET extracted = $2::jsonb, extraction_engine = $3, status = $4 WHERE id = $1 RETURNING ${GA_DOC_COLS}`,
    [doc.id, JSON.stringify(extracted), GA_ENGINES[body.engine], status]);
  await gaAudit(qc, {
    bookId: doc.book_id, entity: 'document', entityId: doc.id, action: 'extract', userId: by.id, userName: by.name,
    before: { status: doc.status, fields: was.fields ?? null }, after: { status, engine: body.engine, fields, confidence: gaIntakeConfidence(fields) },
  });
  return gaIntakeDocOut(after);
}

// ── Duplicates ───────────────────────────────────────────────────────────────────────────────

// The values a document is judged by: what the person confirmed when the draft was made, else what was read. `over` lays the values
// on a review screen over them (the duplicates the screen asks about before it makes a draft).
function gaJudgedValues(doc, over = {}) {
  const x = isObject(doc.extracted) ? doc.extracted : {};
  const field = key => x.fields?.[key]?.value ?? null;
  const review = x.review ?? {};
  const pick = (key, readKey = key) => (over[key] !== undefined ? over[key] : review[key] !== undefined ? review[key] : field(readKey));
  return {
    gstin: pick('party_gstin') ? gaTaxId(String(pick('party_gstin'))) : null,
    invoice_no: pick('invoice_no'),
    total_paise: pick('total_paise'),
    invoice_date: pick('invoice_date'),
    party_ledger_id: over.party_ledger_id ?? review.party_ledger_id ?? null,
  };
}

// What already in the books looks like this document (each { kind, level, message, document | voucher }):
//   file              another document with the same bytes (an archived copy, or one kept before this was)
//   gstin_invoice     the party's GSTIN and the invoice number: another document read or reviewed with both, or a voucher (not
//                     discarded, not reversed) whose reference or a line's bill ref is the number, of the party with that GSTIN (on its
//                     ledger, or on the voucher's GST row)
//   amount_date_party the same total on the same date with the same party (its ledger, or its GSTIN): a voucher or a document
// The draft made from this very document is never its own duplicate. `rd` is the pool's q or the transaction's qc.
export async function gaIntakeDuplicates(rd, doc, over = {}) {
  const v = gaJudgedValues(doc, over);
  const out = [];
  const seenDocs = new Set([doc.id]);
  const seenVouchers = new Set();
  if (doc.voucher_id) seenVouchers.add(doc.voucher_id);
  const docOut = d => ({ id: d.id, file_name: d.file_name, status: d.status, uploaded_by: d.uploaded_by, uploaded_at: d.uploaded_at, voucher_id: d.voucher_id });
  const vOut = r => ({ id: r.id, number: r.number, status: r.status, voucher_type: r.voucher_type, voucher_date: r.voucher_date, total_paise: gaToPaise(r.total) });

  for (const d of await rd(
    `SELECT id, file_name, status, uploaded_by, uploaded_at, voucher_id FROM ga_documents WHERE book_id = $1 AND sha256 = $2 AND id <> $3 ORDER BY id`,
    [doc.book_id, doc.sha256, doc.id])) {
    seenDocs.add(d.id);
    out.push({ kind: 'file', level: 'exact', document: docOut(d), message: `The same file: ${d.file_name}, uploaded by ${d.uploaded_by ?? 'someone'}${d.status === 'archived' ? ' (archived)' : ''}.` });
  }
  const invKey = gaIntakeInvoiceKey(v.invoice_no);
  if (v.gstin && invKey) {
    for (const d of await rd(
      `SELECT id, file_name, status, uploaded_by, uploaded_at, voucher_id FROM ga_documents
        WHERE book_id = $1 AND id <> $2 AND status <> 'archived'
          AND upper(regexp_replace(COALESCE(extracted->'review'->>'invoice_no', extracted->'fields'->'invoice_no'->>'value', ''), '\\s', '', 'g')) = $3
          AND upper(COALESCE(extracted->'review'->>'party_gstin', extracted->'fields'->'party_gstin'->>'value', '')) = $4
        ORDER BY id`, [doc.book_id, doc.id, invKey, v.gstin])) {
      if (seenDocs.has(d.id)) continue;
      seenDocs.add(d.id);
      out.push({ kind: 'gstin_invoice', level: 'likely', document: docOut(d), message: `${d.file_name} is invoice ${v.invoice_no} of ${v.gstin} too.` });
    }
    for (const r of await rd(
      `SELECT v.id, v.number, v.status, v.voucher_type, v.voucher_date, v.total FROM ga_vouchers v
        WHERE v.book_id = $1 AND v.status IN ('draft', 'submitted', 'posted') AND v.reversed_by_id IS NULL AND v.reversal_of_id IS NULL
          AND (upper(regexp_replace(COALESCE(v.reference, ''), '\\s', '', 'g')) = $2
               OR EXISTS (SELECT 1 FROM ga_voucher_lines l WHERE l.voucher_id = v.id AND upper(regexp_replace(COALESCE(l.bill_ref, ''), '\\s', '', 'g')) = $2))
          AND (EXISTS (SELECT 1 FROM ga_voucher_lines l JOIN ga_ledgers g ON g.id = l.ledger_id WHERE l.voucher_id = v.id AND upper(COALESCE(g.gstin, '')) = $3)
               OR EXISTS (SELECT 1 FROM ga_voucher_taxes t WHERE t.voucher_id = v.id AND upper(COALESCE(t.party_gstin, '')) = $3))
        ORDER BY v.id`, [doc.book_id, invKey, v.gstin])) {
      if (seenVouchers.has(r.id)) continue;
      seenVouchers.add(r.id);
      out.push({ kind: 'gstin_invoice', level: 'likely', voucher: vOut(r),
        message: `${r.number ?? `A ${r.status} entry`} of ${r.voucher_date} is invoice ${v.invoice_no} of ${v.gstin} (${inr(gaToPaise(r.total))}).` });
    }
  }
  if (Number.isSafeInteger(v.total_paise) && v.total_paise > 0 && v.invoice_date && (v.party_ledger_id || v.gstin)) {
    for (const r of await rd(
      `SELECT v.id, v.number, v.status, v.voucher_type, v.voucher_date, v.total FROM ga_vouchers v
        WHERE v.book_id = $1 AND v.status IN ('draft', 'submitted', 'posted') AND v.reversed_by_id IS NULL AND v.reversal_of_id IS NULL
          AND v.total = $2::numeric AND v.voucher_date = $3
          AND (($4::int IS NOT NULL AND (v.party_ledger_id = $4 OR EXISTS (SELECT 1 FROM ga_voucher_lines l WHERE l.voucher_id = v.id AND l.ledger_id = $4)))
               OR ($5::text IS NOT NULL AND EXISTS (SELECT 1 FROM ga_voucher_lines l JOIN ga_ledgers g ON g.id = l.ledger_id
                                                      WHERE l.voucher_id = v.id AND upper(COALESCE(g.gstin, '')) = $5)))
        ORDER BY v.id`, [doc.book_id, gaFromPaise(v.total_paise), v.invoice_date, v.party_ledger_id, v.gstin])) {
      if (seenVouchers.has(r.id)) continue;
      seenVouchers.add(r.id);
      out.push({ kind: 'amount_date_party', level: 'possible', voucher: vOut(r),
        message: `${r.number ?? `A ${r.status} entry`} of the same party is ${inr(v.total_paise)} on ${v.invoice_date} too.` });
    }
    if (v.gstin) {
      for (const d of await rd(
        `SELECT id, file_name, status, uploaded_by, uploaded_at, voucher_id FROM ga_documents
          WHERE book_id = $1 AND id <> $2 AND status <> 'archived'
            AND COALESCE(extracted->'review'->>'total_paise', extracted->'fields'->'total_paise'->>'value') = $3
            AND COALESCE(extracted->'review'->>'invoice_date', extracted->'fields'->'invoice_date'->>'value') = $4
            AND upper(COALESCE(extracted->'review'->>'party_gstin', extracted->'fields'->'party_gstin'->>'value', '')) = $5
          ORDER BY id`, [doc.book_id, doc.id, String(v.total_paise), v.invoice_date, v.gstin])) {
        if (seenDocs.has(d.id)) continue;
        seenDocs.add(d.id);
        out.push({ kind: 'amount_date_party', level: 'possible', document: docOut(d), message: `${d.file_name} is ${inr(v.total_paise)} of the same party on ${v.invoice_date} too.` });
      }
    }
  }
  return out;
}

// ── Reading ──────────────────────────────────────────────────────────────────────────────────

const GA_LIST_VIEWS = Object.freeze({
  review: "d.status IN ('new', 'extracted')",
  drafted: "d.status = 'reviewed'",
  rejected: "d.status = 'rejected'",
  all: "d.status <> 'archived'",
});

// The inbox (GET /general-accounting/intake/documents?book=&view=&kind=&q=): the documents uploaded for entry, newest first, with what
// was read (the party, the invoice number, the total, the mean confidence), the draft made from each and its state, and the counts of
// each view. Documents attached to a record from its panel (RecordPanel) are not inbox documents and are not listed.
export async function gaIntakeList(bookId, { view = 'review', kind = null, search = null } = {}) {
  if (!Object.prototype.hasOwnProperty.call(GA_LIST_VIEWS, view)) throw gaBad(`view is one of: ${Object.keys(GA_LIST_VIEWS).join(', ')}.`, 'view');
  if (kind != null && kind !== '' && !GA_INTAKE_KINDS.includes(kind)) throw gaBad(`kind is one of: ${GA_INTAKE_KINDS.join(', ')}.`, 'kind');
  const text = gaOptionalText(search, 'q', 100);
  const args = [bookId];
  const arg = v => { args.push(v); return `$${args.length}`; };
  const where = ["d.book_id = $1", "d.extracted->>'origin' = 'inbox'", GA_LIST_VIEWS[view]];
  if (kind) where.push(`d.kind = ${arg(kind)}`);
  if (text) {
    const like = arg(`%${text.replace(/[!%_]/g, '!$&')}%`);
    where.push(`(d.file_name ILIKE ${like} ESCAPE '!' OR COALESCE(d.extracted->'fields'->'party_name'->>'value', '') ILIKE ${like} ESCAPE '!'
               OR COALESCE(d.extracted->'fields'->'invoice_no'->>'value', '') ILIKE ${like} ESCAPE '!')`);
  }
  const rows = await q(
    `SELECT d.id, d.book_id, d.kind, d.file_name, d.mime, d.size_bytes, d.sha256, d.status, d.extracted, d.extraction_engine, d.duplicate_of_id,
            d.voucher_id, d.notes, d.uploaded_by_id, d.uploaded_by, d.uploaded_at,
            v.number AS voucher_number, v.status AS voucher_status, v.voucher_type, v.reversed_by_id AS voucher_reversed_by,
            (SELECT COUNT(*)::int FROM ga_documents o WHERE o.book_id = d.book_id AND o.sha256 = d.sha256 AND o.id <> d.id) AS same_file
       FROM ga_documents d LEFT JOIN ga_vouchers v ON v.id = d.voucher_id
      WHERE ${where.join(' AND ')}
      ORDER BY d.uploaded_at DESC, d.id DESC LIMIT 500`, args);
  const counts = await one(
    `SELECT COUNT(*) FILTER (WHERE status IN ('new', 'extracted'))::int AS review, COUNT(*) FILTER (WHERE status = 'reviewed')::int AS drafted,
            COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected, COUNT(*) FILTER (WHERE status <> 'archived')::int AS "all",
            COUNT(*) FILTER (WHERE status = 'new')::int AS unread
       FROM ga_documents WHERE book_id = $1 AND extracted->>'origin' = 'inbox'`, [bookId]);
  return {
    documents: rows.map(r => {
      const out = gaIntakeDocOut(r);
      const f = out.extracted?.fields ?? {};
      return {
        ...out, extracted: undefined,
        party_name: out.review?.party_name ?? f.party_name?.value ?? null, invoice_no: out.review?.invoice_no ?? f.invoice_no?.value ?? null,
        invoice_date: out.review?.invoice_date ?? f.invoice_date?.value ?? null, total_paise: out.review?.total_paise ?? f.total_paise?.value ?? null,
        confidence: gaIntakeConfidence(f), read: Boolean(out.extracted), same_file: r.same_file,
        voucher: r.voucher_id ? { id: r.voucher_id, number: r.voucher_number, status: r.voucher_status, voucher_type: r.voucher_type, reversed: r.voucher_reversed_by != null } : null,
      };
    }),
    counts,
  };
}

// The book's own identity, which the reader never takes for the party's: its GSTINs (the tax profile's and its billing entity's) and
// its names (the book's, the legal name, the billing entity's).
export async function gaIntakeOwn(rd, bookId) {
  const [b] = await rd(
    `SELECT b.name, b.code, p.gstin AS profile_gstin, p.legal_name, p.state_code, e.gstin AS entity_gstin, e.name AS entity_name
       FROM ga_books b LEFT JOIN ga_tax_profiles p ON p.book_id = b.id LEFT JOIN billing_entities e ON e.id = b.billing_entity_id WHERE b.id = $1`, [bookId]);
  if (!b) return { name: null, code: null, gstins: [], names: [], state_code: null };
  const gstins = [...new Set([b.profile_gstin, b.entity_gstin].map(g => gaTaxId(g ?? '')).filter(g => g && !gaGstinProblem(g)))];
  return { name: b.name, code: b.code, gstins, names: [...new Set([b.name, b.legal_name, b.entity_name].filter(Boolean))],
    state_code: b.state_code ?? (gstins[0] ? gaStateOfGstin(gstins[0]) : null) };
}

// One document for its review screen: the document, what was read, the duplicates, the draft made from it, the records it is
// attached to, and the book's own GSTIN and name (which the reader never takes for the party's).
export async function gaIntakeView(id) {
  const doc = await one(`SELECT ${GA_DOC_COLS} FROM ga_documents WHERE id = $1`, [id]);
  if (!doc) throw gaMissing();
  const voucher = doc.voucher_id
    ? await one('SELECT id, number, status, voucher_type, voucher_date, total, reversed_by_id FROM ga_vouchers WHERE id = $1', [doc.voucher_id]) : null;
  const links = await q(
    `SELECT l.id, l.entity, l.entity_id, l.linked_by, l.linked_at, v.number AS voucher_number FROM ga_links l
       LEFT JOIN ga_vouchers v ON l.entity = 'voucher' AND v.id = l.entity_id WHERE l.document_id = $1 ORDER BY l.id`, [doc.id]);
  const own = await gaIntakeOwn(q, doc.book_id);
  return {
    document: gaIntakeDocOut(doc),
    voucher: voucher ? { id: voucher.id, number: voucher.number, status: voucher.status, voucher_type: voucher.voucher_type, voucher_date: voucher.voucher_date,
      total_paise: gaToPaise(voucher.total), reversed: voucher.reversed_by_id != null } : null,
    links,
    duplicates: await gaIntakeDuplicates(q, doc),
    book: own,
  };
}

// A document's bytes for the preview and Alt+I (GET …/file).
export async function gaIntakeFile(id) {
  const row = await one('SELECT id, book_id, file_name, mime, content FROM ga_documents WHERE id = $1', [id]);
  if (!row || row.content == null) throw gaError(404, 'GA_NOT_FOUND', "That document's file is not kept in the books.");
  return row;
}

// ── The draft ────────────────────────────────────────────────────────────────────────────────

const GA_DRAFT_KINDS = Object.freeze({ purchase: 'purchase_bill', expense: 'purchase_bill', receipt: 'receipt' });

const paiseOf = (value, field, what) => {
  if (value == null || value === '') return null;
  if (!Number.isSafeInteger(value) || value < 0 || value >= GA_MAX_PAISE) throw gaError(400, 'GA_BAD_AMOUNT', `${what}: an amount is whole paise.`, { field });
  return value;
};
const dayOf = (value, field, what) => {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !gaIsValidDate(value)) throw gaError(400, 'GA_BAD_DATE', `${what} isn't a date written YYYY-MM-DD.`, { field });
  return value;
};

// The reviewed values (the inbox's own form) as the receivables and payables slice's form of a purchase bill or a receipt
// (ga-arap-build.js gaArapCleanForm): what its builder turns into the draft's lines and tax rows. PURE.
//   purchase / expense   one item line: the ledger the bill is booked to (purchases or an expense), the HSN/SAC, the taxable value,
//                        the GST rate (the active rule's for the HSN, or the one read, confirmed by the person), the input tax credit;
//                        the supplier's invoice number as the reference and the party line's bill ref, its date as the bill date
//   receipt              the bank or cash ledger and the amount; Agst Ref the bill of the invoice number when it is open (`billId`),
//                        else on account
export function gaIntakeArapForm(values, { billId = null } = {}) {
  const v = values ?? {};
  const narration = v.narration || null;
  if (v.kind === 'receipt') {
    return {
      party_ledger_id: v.party_ledger_id, date: v.date, narration, reference: v.bill_no || null,
      bank_ledger_id: v.bank_ledger_id, amount_paise: v.amount_paise,
      settlement: billId ? { mode: 'pick', bills: [{ bill_id: billId, amount_paise: v.amount_paise }] } : { mode: v.settlement === 'auto' ? 'auto' : 'on_account' },
    };
  }
  return {
    party_ledger_id: v.party_ledger_id, date: v.date, narration, reference: v.bill_no || null,
    bill_ref: v.bill_no || null, bill_date: v.bill_date || null, due_date: v.due_date || null,
    place_of_supply: v.place_of_supply || null, supplier_state: v.supplier_state || null, reverse_charge: v.reverse_charge === true,
    round_off: v.round_off !== false,
    lines: [{
      ledger_id: v.ledger_id, description: v.description || null, hsn_sac: v.hsn_sac || null, amount_paise: v.taxable_paise,
      tax_type: v.tax_type || 'taxable', gst_rate: v.gst_rate ?? null, rate_confirmed: v.rate_confirmed === true, itc: v.itc || 'eligible',
    }],
    tds: v.tds?.apply ? { apply: true, rule_id: v.tds.rule_id ?? null, rate: v.tds.rate ?? null, rate_confirmed: v.tds.rate_confirmed === true } : { apply: false },
  };
}

// The inbox form, checked for shape: what the person reviewed. PURE.
export function gaIntakeCleanReview(input) {
  const b = isObject(input) ? input : {};
  if (!Object.prototype.hasOwnProperty.call(GA_DRAFT_KINDS, b.kind)) throw gaBad('The draft is a purchase bill (purchase), an expense bill (expense) or a receipt (receipt).', 'kind');
  const id = (value, field, what) => {
    if (value == null || value === '') return null;
    const n = gaIdOf(value);
    if (n == null) throw gaBad(`${what} isn't one of this book's.`, field);
    return n;
  };
  const textOf = (value, field, max) => gaOptionalText(value == null ? null : String(value), field, max);
  const out = {
    kind: b.kind,
    party_ledger_id: id(b.party_ledger_id, 'party_ledger_id', 'The party'),
    date: dayOf(b.date, 'date', 'The date'),
    bill_no: textOf(b.bill_no, 'bill_no', 100),
    bill_date: dayOf(b.bill_date, 'bill_date', 'The invoice date'),
    due_date: dayOf(b.due_date, 'due_date', 'The due date'),
    narration: textOf(b.narration, 'narration', 2000),
    party_gstin: b.party_gstin ? gaTaxId(String(b.party_gstin)) : null,
    party_name: textOf(b.party_name, 'party_name', 255),
    total_paise: paiseOf(b.total_paise, 'total_paise', 'The total'),
    confirm_duplicates: b.confirm_duplicates === true,
    client_key: b.client_key ?? null,
  };
  if (b.kind === 'receipt') {
    out.bank_ledger_id = id(b.bank_ledger_id, 'bank_ledger_id', 'The bank or cash ledger');
    out.amount_paise = paiseOf(b.amount_paise, 'amount_paise', 'The amount');
    out.settlement = b.settlement === 'auto' ? 'auto' : 'on_account';
  } else {
    out.ledger_id = id(b.ledger_id, 'ledger_id', 'The ledger the bill is booked to');
    out.hsn_sac = b.hsn_sac ? String(b.hsn_sac).replace(/[\s.]/g, '') : null;
    if (out.hsn_sac && !/^[0-9]{2,8}$/.test(out.hsn_sac)) throw gaBad('An HSN or SAC code is 2 to 8 digits.', 'hsn_sac');
    out.taxable_paise = paiseOf(b.taxable_paise, 'taxable_paise', 'The taxable value');
    out.gst_rate = b.gst_rate == null || b.gst_rate === '' ? null : Number(b.gst_rate);
    if (out.gst_rate != null && !(out.gst_rate >= 0 && out.gst_rate <= 100)) throw gaBad('The GST rate is a percentage.', 'gst_rate');
    out.rate_confirmed = b.rate_confirmed === true;
    out.tax_type = ['taxable', 'exempt', 'nil', 'non_gst'].includes(b.tax_type) ? b.tax_type : 'taxable';
    out.itc = ['eligible', 'ineligible', 'blocked'].includes(b.itc) ? b.itc : 'eligible';
    out.reverse_charge = b.reverse_charge === true;
    out.place_of_supply = b.place_of_supply && /^[0-9]{2}$/.test(String(b.place_of_supply)) ? String(b.place_of_supply) : null;
    out.supplier_state = b.supplier_state && /^[0-9]{2}$/.test(String(b.supplier_state)) ? String(b.supplier_state) : null;
    out.description = textOf(b.description, 'description', 500);
    out.round_off = b.round_off !== false;
    out.tds = isObject(b.tds) && b.tds.apply === true
      ? { apply: true, rule_id: id(b.tds.rule_id, 'tds.rule_id', 'The TDS rule'), rate: b.tds.rate ?? null, rate_confirmed: b.tds.rate_confirmed === true } : { apply: false };
  }
  return out;
}

// What the draft would be, without saving it (POST …/preview): the receivables slice's build of the reviewed values (its lines with
// their ledgers, its tax rows, its totals, its warnings and problems: gaArapPreview), and the duplicates of the values on screen. A pool
// read: it writes nothing.
export async function gaIntakePreview(id, input) {
  const review = gaIntakeCleanReview(input);
  const doc = await one(`SELECT ${GA_DOC_COLS} FROM ga_documents WHERE id = $1`, [id]);
  if (!doc) throw gaMissing();
  let billId = null;
  if (review.kind === 'receipt' && review.bill_no && review.party_ledger_id) {
    billId = (await one(`SELECT id FROM ga_bills WHERE book_id = $1 AND ledger_id = $2 AND lower(bill_ref) = lower($3) AND status = 'open' ORDER BY id LIMIT 1`,
      [doc.book_id, review.party_ledger_id, review.bill_no]))?.id ?? null;
  }
  const kind = GA_DRAFT_KINDS[review.kind];
  const preview = await gaArapPreview(q, doc.book_id, { kind, form: gaIntakeArapForm(review, { billId }) });
  const duplicates = await gaIntakeDuplicates(q, doc, {
    party_gstin: review.party_gstin ?? undefined, invoice_no: review.bill_no ?? undefined,
    total_paise: review.total_paise ?? (review.kind === 'receipt' ? review.amount_paise : undefined) ?? undefined,
    invoice_date: review.bill_date ?? review.date ?? undefined, party_ledger_id: review.party_ledger_id ?? undefined,
  });
  return { kind, preview, duplicates, bill_id: billId };
}

// Make the draft a document was reviewed into (POST …/draft). The document is locked first; one whose draft or voucher stands (not
// discarded, not reversed) answers that one (existing: true) and makes nothing. A rejected or archived document makes nothing (409).
// The duplicates are asked about: any there are refuse the draft (409 GA_EXISTS, the list in `duplicates`) until the person says to go
// on (confirm_duplicates) — a warning, never a wall. The draft is made by gaArapCreateEntry (S2) in the person's name, then the
// document is linked to it, kept on it and marked reviewed, with what was confirmed in extracted.review. Answers { voucher, preview,
// warnings, document, existing }.
export async function gaIntakeMakeDraft(qc, oc, id, input, actor) {
  const by = gaWho(actor);
  const review = gaIntakeCleanReview(input);
  const doc = await oc(`SELECT ${GA_DOC_COLS} FROM ga_documents WHERE id = $1 FOR UPDATE`, [id]);
  if (!doc) throw gaMissing();
  if (doc.status === 'rejected' || doc.status === 'archived') throw gaError(409, 'GA_BAD_INPUT', `This document is ${doc.status}: restore it before a draft is made from it.`);
  if (doc.kind === 'bank_statement') throw gaError(409, 'GA_BAD_INPUT', 'A bank statement is imported in Banking, line by line, and matched there: open it from Banking › Statements.');
  if (doc.voucher_id) {
    const v = await oc('SELECT id, number, status, voucher_type, reversed_by_id FROM ga_vouchers WHERE id = $1', [doc.voucher_id]);
    if (v && v.status !== 'discarded' && v.reversed_by_id == null) {
      return { voucher: v, existing: true, document: gaIntakeDocOut(doc), warnings: [`A ${v.status} entry was made from this document already (${v.number ?? `#${v.id}`}).`] };
    }
  }
  if (!review.confirm_duplicates) {
    const duplicates = await gaIntakeDuplicates(qc, doc, {
      party_gstin: review.party_gstin ?? undefined, invoice_no: review.bill_no ?? undefined,
      total_paise: review.total_paise ?? (review.kind === 'receipt' ? review.amount_paise : undefined) ?? undefined,
      invoice_date: review.bill_date ?? review.date ?? undefined, party_ledger_id: review.party_ledger_id ?? undefined,
    });
    if (duplicates.length) {
      throw gaError(409, 'GA_EXISTS', `This looks like something already in the books: ${duplicates[0].message}${duplicates.length > 1 ? ` (and ${duplicates.length - 1} more)` : ''} Make the draft anyway only if it is a different bill.`,
        { duplicates });
    }
  }
  // A receipt against an invoice of the book: its open bill, when the number names one of the party's.
  let billId = null;
  if (review.kind === 'receipt' && review.bill_no && review.party_ledger_id) {
    billId = (await oc(`SELECT id FROM ga_bills WHERE book_id = $1 AND ledger_id = $2 AND lower(bill_ref) = lower($3) AND status = 'open' ORDER BY id LIMIT 1`,
      [doc.book_id, review.party_ledger_id, review.bill_no]))?.id ?? null;
  }
  const kind = GA_DRAFT_KINDS[review.kind];
  const made = await gaArapCreateEntry(qc, oc, { book_id: doc.book_id, kind, form: gaIntakeArapForm(review, { billId }), client_key: review.client_key }, actor);
  const voucher = made.voucher;
  const link = await oc(
    `INSERT INTO ga_links (book_id, document_id, entity, entity_id, linked_by_id, linked_by, created_by_id, created_by)
     VALUES ($1, $2, 'voucher', $3, $4, $5, $4, $5) ON CONFLICT (document_id, entity, entity_id) DO NOTHING RETURNING id`,
    [doc.book_id, doc.id, voucher.id, by.id, by.name]);
  if (link) {
    await gaAudit(qc, { bookId: doc.book_id, entity: 'document', entityId: doc.id, action: 'link', userId: by.id, userName: by.name,
      after: { entity: 'voucher', entity_id: voucher.id, file_name: doc.file_name } });
  }
  const was = isObject(doc.extracted) ? doc.extracted : {};
  const extracted = { ...was, origin: was.origin ?? 'inbox', review: {
    kind: review.kind, party_ledger_id: review.party_ledger_id, party_gstin: review.party_gstin, party_name: review.party_name,
    invoice_no: review.bill_no, invoice_date: review.bill_date ?? review.date, total_paise: review.total_paise ?? review.amount_paise ?? null,
    reviewed_at: new Date().toISOString(), reviewed_by: by.name, reviewed_by_id: by.id,
  } };
  const after = await oc(
    `UPDATE ga_documents SET status = 'reviewed', voucher_id = $2, extracted = $3::jsonb WHERE id = $1 RETURNING ${GA_DOC_COLS}`,
    [doc.id, voucher.id, JSON.stringify(extracted)]);
  await gaAudit(qc, {
    bookId: doc.book_id, entity: 'document', entityId: doc.id, action: 'draft', userId: by.id, userName: by.name,
    before: { status: doc.status, voucher_id: doc.voucher_id }, after: { status: 'reviewed', voucher_id: voucher.id, kind },
  });
  return { voucher, preview: made.preview, warnings: made.warnings ?? [], document: gaIntakeDocOut(after), existing: Boolean(voucher.existing) };
}

// Reject a document (not to be entered: a quotation, a copy, a mistake), with a reason; or put a rejected one back to be read.
export async function gaIntakeReject(qc, oc, id, reason, actor) {
  const by = gaWho(actor);
  const why = gaOptionalText(reason, 'reason', 500);
  const doc = await oc(`SELECT ${GA_DOC_COLS} FROM ga_documents WHERE id = $1 FOR UPDATE`, [id]);
  if (!doc) throw gaMissing();
  if (doc.status === 'rejected') return gaIntakeDocOut(doc);
  if (doc.status === 'reviewed' || doc.status === 'posted') throw gaError(409, 'GA_BAD_INPUT', 'A draft was made from this document: discard or reverse that entry instead.');
  if (!why) throw gaError(400, 'GA_REASON_REQUIRED', 'Say why the document is not to be entered: the reason stays with it.');
  const after = await oc(`UPDATE ga_documents SET status = 'rejected', notes = $2 WHERE id = $1 RETURNING ${GA_DOC_COLS}`,
    [doc.id, [doc.notes, `Rejected by ${by.name}: ${why}`].filter(Boolean).join('\n').slice(0, 2000)]);
  await gaAudit(qc, { bookId: doc.book_id, entity: 'document', entityId: doc.id, action: 'reject', userId: by.id, userName: by.name, reason: why,
    before: { status: doc.status }, after: { status: 'rejected' } });
  return gaIntakeDocOut(after);
}

export async function gaIntakeRestore(qc, oc, id, actor) {
  const by = gaWho(actor);
  const doc = await oc(`SELECT ${GA_DOC_COLS} FROM ga_documents WHERE id = $1 FOR UPDATE`, [id]);
  if (!doc) throw gaMissing();
  if (doc.status !== 'rejected') return gaIntakeDocOut(doc);
  const status = isObject(doc.extracted) && doc.extracted.fields ? 'extracted' : 'new';
  const after = await oc(`UPDATE ga_documents SET status = $2 WHERE id = $1 RETURNING ${GA_DOC_COLS}`, [doc.id, status]);
  await gaAudit(qc, { bookId: doc.book_id, entity: 'document', entityId: doc.id, action: 'restore', userId: by.id, userName: by.name,
    before: { status: 'rejected' }, after: { status } });
  return gaIntakeDocOut(after);
}

// ── Demo (local preview only) ────────────────────────────────────────────────────────────────

const SAMPLES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'ga-samples');

// The text of a PDF as the browser's reader sees it (pdf.js runs: the same items, the same lines), for the demo seed and tests.
export async function gaIntakePdfLines(bytes) {
  const { loadPdfjs } = await import('./poparse.js');
  const { getDocument } = await loadPdfjs();
  const doc = await getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, isEvalSupported: false }).promise;
  const items = [];
  for (let p = 1; p <= doc.numPages; p += 1) {
    const page = await doc.getPage(p);
    for (const it of (await page.getTextContent()).items) {
      if (String(it.str).trim()) items.push({ page: p, str: it.str, x: it.transform[4], y: it.transform[5], w: it.width || 0 });
    }
  }
  return { pages: gaIntakeLinesFromItems(items), count: doc.numPages };
}

// The slice's demo (design §12; docs/ga-samples): one document in the inbox, the sample purchase invoice, read the way the browser
// reads it and its suggestions saved; a masters import (the sample Tally masters) committed; and a Day Book import (the sample Tally
// Day Book, its invoices lettered with the book's code) committed. The sample Day Book is dated November 2026; when those days come before the book's open months (the local
// preview's books begin on 1 January 2027), each date is moved by whole months into the first open month, keeping its day, and the
// import's file name says so: the entries are fictional either way. Everything goes through this slice's own functions, so every row
// is a real, audited workflow. `actors.accountant` uploads and reads; `actors.approver` (who holds import, approve, ledger and admin)
// imports and commits. Run only against a test boot or the local preview.
export async function gaSeedIntakeDemo(qc, oc, { bookId, actors }) {
  const { gaReadTallyXml, gaTallyUploadBody } = await import('../../client/src/lib/general-accounting/tally-xml.js');
  const mig = await import('./ga-migration.js');
  const approver = actors?.approver ?? actors?.md ?? actors?.owner;
  const accountant = actors?.accountant ?? approver;
  if (!approver || !accountant) throw new Error('gaSeedIntakeDemo needs actors { accountant, approver }');

  // Run again (the local preview boots it every time), it finds its own work and makes nothing new: the inbox finds the file by its hash
  // and keeps the reading it has; each import is found by the sample's file name and is not uploaded or committed a second time.
  const earlier = async (purpose, file) => oc(
    `SELECT id FROM ga_imports WHERE book_id = $1 AND purpose = $2 AND EXISTS (SELECT 1 FROM unnest(file_names) f WHERE f LIKE $3)
      ORDER BY id LIMIT 1`, [bookId, purpose, `${file}%`]);
  const countsOf = async importId => Object.fromEntries((await qc(
    `SELECT status, COUNT(*)::int AS n FROM (SELECT status FROM ga_import_masters WHERE import_id = $1
                                             UNION ALL SELECT status FROM ga_import_vouchers WHERE import_id = $1) x GROUP BY status`,
    [importId])).map(r => [r.status, r.n]));

  // 1. The inbox: the sample invoice, read.
  const pdf = fs.readFileSync(path.join(SAMPLES, 'demo-purchase-invoice.pdf'));
  const up = await gaIntakeUpload(qc, oc, {
    book_id: bookId, kind: 'invoice', file_name: 'demo-purchase-invoice.pdf', content_base64: pdf.toString('base64'),
    notes: 'Sample invoice (Demo) for the document inbox.',
  }, accountant);
  const { pages, count } = await gaIntakePdfLines(pdf);
  const own = await gaIntakeOwn(qc, bookId);
  const read = gaIntakeRead(pages, { ownGstins: own.gstins, ownNames: own.names, states: GA_IN_STATES });
  const document = up.existing && up.document.extracted
    ? up.document
    : await gaIntakeSaveExtraction(qc, oc, up.document.id, {
      engine: 'pdf_text', pages: count, text_chars: read.text_chars, fields: read.fields, warnings: read.warnings,
    }, accountant);

  // 2. Masters.
  let mastersId = (await earlier('masters', 'demo-tally-masters.xml'))?.id ?? null;
  let mastersDone = null;
  if (mastersId == null) {
    const masters = gaReadTallyXml(fs.readFileSync(path.join(SAMPLES, 'demo-tally-masters.xml'), 'utf8'));
    mastersId = await mig.gaMigCreateImport(qc, oc, gaTallyUploadBody({ bookId, read: masters, purpose: 'masters', fileName: 'demo-tally-masters.xml' }), approver);
    mastersDone = await mig.gaMigCommitAll(qc, oc, mastersId, approver);
  }
  const daybookEarlier = (await earlier('vouchers', 'demo-tally-daybook.xml'))?.id ?? null;
  if (daybookEarlier != null) {
    const vouchers = await qc(
      `SELECT v.id AS voucher_id, v.number, v.status FROM ga_import_vouchers r JOIN ga_vouchers v ON v.id = r.voucher_id
        WHERE r.import_id = $1 ORDER BY r.row_no`, [daybookEarlier]);
    return {
      document_id: document.id, fields_read: Object.values(document.extracted?.fields ?? read.fields).filter(Boolean).length,
      masters_import_id: mastersId, masters: mastersDone?.status_counts ?? await countsOf(mastersId),
      daybook_import_id: daybookEarlier, daybook: await countsOf(daybookEarlier), vouchers, again: true,
    };
  }

  // 3. The Day Book, its dates moved into the book's open months when they fall before them.
  let daybookXml = fs.readFileSync(path.join(SAMPLES, 'demo-tally-daybook.xml'), 'utf8');
  const open = await oc(`SELECT start_date FROM ga_periods WHERE book_id = $1 AND status = 'open' ORDER BY start_date LIMIT 1`, [bookId]);
  let fileName = 'demo-tally-daybook.xml';
  if (open) {
    const dates = [...daybookXml.matchAll(/<DATE>(\d{8})<\/DATE>/g)].map(m => m[1]);
    const first = dates.sort()[0];
    if (first && `${first.slice(0, 4)}-${first.slice(4, 6)}-${first.slice(6, 8)}` < open.start_date) {
      const months = (Number(open.start_date.slice(0, 4)) - Number(first.slice(0, 4))) * 12 + (Number(open.start_date.slice(5, 7)) - Number(first.slice(4, 6)));
      const moved = d => {
        const total = Number(d.slice(0, 4)) * 12 + (Number(d.slice(4, 6)) - 1) + months;
        const y = Math.floor(total / 12);
        const m = (total % 12) + 1;
        const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
        return `${y}${String(m).padStart(2, '0')}${String(Math.min(Number(d.slice(6, 8)), last)).padStart(2, '0')}`;
      };
      daybookXml = daybookXml.replace(/<DATE>(\d{8})<\/DATE>/g, (_, d) => `<DATE>${moved(d)}</DATE>`);
      fileName = `demo-tally-daybook.xml (dates moved ${months} months into the open books)`;
    }
  }
  // Its invoices lettered with the book's code (DEMO/26-27/101 → CI/26-27/101), as each Tally company's own series is: a sales invoice keeps
  // the number Tally issued, and a voucher number is used once across the books (plan 2026-11-23-ga-own-invoicing Task 12), so the
  // sample imported into a second book would otherwise clash with the first's and be refused.
  const book = await oc('SELECT code FROM ga_books WHERE id = $1', [bookId]);
  if (book?.code) daybookXml = daybookXml.replaceAll('DEMO/26-27/', `${book.code}/26-27/`);
  const daybook = gaReadTallyXml(daybookXml);
  const daybookId = await mig.gaMigCreateImport(qc, oc, gaTallyUploadBody({ bookId, read: daybook, purpose: 'vouchers', fileName }), approver);
  const daybookDone = await mig.gaMigCommitAll(qc, oc, daybookId, approver);
  return {
    document_id: document.id, fields_read: Object.values(read.fields).filter(Boolean).length,
    masters_import_id: mastersId, masters: mastersDone?.status_counts ?? await countsOf(mastersId),
    daybook_import_id: daybookId, daybook: daybookDone.status_counts,
    vouchers: daybookDone.results.filter(r => r.voucher_id).map(r => ({ voucher_id: r.voucher_id, number: r.number, status: r.voucher_status })),
  };
}
