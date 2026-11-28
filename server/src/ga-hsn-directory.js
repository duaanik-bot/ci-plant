// General Accounting — GSTN's HSN/SAC list inside the books (design docs/superpowers/specs/2026-11-21-ga-gateway-ledgers-hsn-incometax-design.md
// §D, plan Task 3; research docs/superpowers/specs/2026-11-21-ga-hsn-directory-notes.md). The owner's words: "whenever we type in the code of a
// particular product, its narration shows". Migration 20261121130000_ga_hsn_directory.sql keeps the list (ga_hsn_directory, every book's) and
// the log of every file of it read (ga_hsn_directory_loads, each in the book whose person pressed).
//
//   gaHsnDownload({ fetchImpl, timeoutMs, maxBytes })         GSTN's file, downloaded: one plain GET of a public file, nothing sent with it
//   gaHsnUploadOf(body)                                       the same file, downloaded by a person and uploaded (base64 in JSON)
//   gaHsnParseWorkbook(buffer, { loadExcel })                 the workbook read and cleaned: { goods, services, problems, cause }
//   gaHsnDiff(current, parsed)                                what a file changes against the list in use
//   gaHsnCheck(qc, oc, { bookId, actor, file, loadExcel })    a file recorded: up to date, or pending with what it changes and its rows
//   gaHsnApply(qc, oc, { bookId, actor, loadId })             the pending file written into the list, in one transaction
//   gaHsnDiscard(qc, oc, { bookId, actor, loadId, reason })   the pending file set aside
//   gaHsnLookup(rd, text, { limit })                          a code with its headings and the codes under it, or words in the descriptions
//   gaHsnStatus(rd, { bookId })                               the file in use, a file waiting for review, the counts, for one book's panel
//
// The rules of the module hold here as everywhere (design 2026-11-20 §3, §9). The download runs with no transaction open (on Vercel the pool
// is ONE client) and gaHsnCheck records it in one transaction after. A function that writes takes the transaction's qc / oc and nothing
// else; this file never imports the pool. Every check, apply and set-aside appends its audit row (entity 'hsn_directory') in the book
// whose person pressed, in the same transaction. One file waits at a time, across the books: an advisory lock first, the partial unique
// index behind it. A check of the file that waits answers with it; a check of the file in use (the SHA-256 of the newest applied) is up to
// date and leaves a waiting file alone; a check of any other file sets the waiting one aside ("A newer file was checked.") and records the
// new one — the newest file wins and nothing is refused (Rulings P5, P5a). A code not in GSTN's list is a warning on screen, never a
// refusal: nothing here stands between a person and a save. Rates
// are not here (GSTN's file has none): they are the book's own rules (ga_hsn_codes.gst_rule_key). The books are kept apart all the same
// (final review, 2026-11-21): a lookup's file says only what identifies GSTN's file, and a load in any answer names who checked it, applied
// it or set it aside — and why — only to the book that was done from, and never names a book (gaHsnLoadFor, gaHsnFileFacts).
//
// A file that could not be had or read is said on screen with what to do, and in the server's log in one line with its cause (gaHsnLog):
// a 502 or a 400 is not a 500, which is all app.js logs. exceljs is loaded outside the parse's try, so a module that will not load is the
// server's fault (a 500), never "not an Excel workbook".
//
// Cleaning, as GSTN's file was on 21 Nov 2026: five codes lost a leading zero when typed as numbers (30559 is 030559); two hold a space
// ("2307 00"); descriptions carry _x000D_, line breaks, tabs and a ~ between a chapter's words and a heading's; SAC codes are stored as
// numbers; and every repaired code repeats a code the file also has written whole. So a code of an odd number of digits gets its zero back,
// spaces go, a description becomes one line with " — " for each ~, numbers are read as text, and a code found twice keeps one row — the one
// GSTN wrote whole over one that needed repair, else the first — and says so among the problems the reviewer sees.
import crypto from 'node:crypto';
import { gaAudit } from './ga-audit.js';
import { gaError } from './ga-errors.js';
import {
  GA_HSN_PORTAL_SEARCH, GA_HSN_SOURCE_URL, GA_HSN_UPLOAD_MAX_BYTES, gaHsnHeadingCodes, gaHsnKind, gaHsnQuery,
} from '../../client/src/lib/general-accounting/hsn.js';

export { GA_HSN_PORTAL_SEARCH, GA_HSN_SOURCE_URL, GA_HSN_UPLOAD_MAX_BYTES };
// The download's ceiling: GSTN's file is about 0.7 MB. (The upload's is the shared lib's: what the upload path's 4 MB of JSON carries.)
export const GA_HSN_DOWNLOAD_MAX_BYTES = 5_000_000;
// Samples a review shows of each kind of change.
export const GA_HSN_SAMPLES = 20;
const GA_HSN_PROBLEMS_MAX = 50;
const GA_HSN_LOCK = 764160;            // the one HSN/SAC list, across the books: a check, an apply and a set-aside, one at a time
const GA_HSN_NEWER = 'A newer file was checked.';
const GA_HSN_HOW = 'Download it from the GST portal and upload it here.';

const gaBad = (message, field) => gaError(400, 'GA_BAD_INPUT', message, field ? { field } : {});

function gaHsnActor(actor) {
  const name = typeof actor?.name === 'string' ? actor.name.trim() : '';
  if (!Number.isSafeInteger(actor?.id) || !name) throw new Error('A change to the HSN/SAC list needs to know who is acting: pass { id, name }');
  return { id: actor.id, name };
}

// Text from a cell, shown in a problem: one line, at most 40 characters.
const gaShown = text => {
  const one = String(text).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return one.length > 40 ? `${one.slice(0, 39)}…` : one;
};

// ── The download ───────────────────────────────────────────────────────────────────────────────────────────────────

const gaSizeText = bytes => (bytes >= 1_000_000 ? `${Math.round(bytes / 100_000) / 10} MB` : `${Math.ceil(bytes / 1000)} KB`);
const gaDownloadFailed = () => gaError(502, 'GA_HSN_DOWNLOAD_FAILED');
const gaDownloadTooBig = maxBytes => gaError(502, 'GA_HSN_DOWNLOAD_FAILED',
  `What came from GSTN is larger than ${gaSizeText(maxBytes)} (GSTN's HSN/SAC file is about 0.7 MB), so it was not read. ${GA_HSN_HOW}`);

// One line in the server's log for a file of GSTN's list that could not be had or read (final review, 2026-11-21), written before the
// refusal is thrown: its code, what happened and the facts of it — an error's name and message (and its cause's), or the answer's HTTP
// status and content type; the address; the bytes. Never the file's contents, and nothing sent with the download (there is nothing: a
// plain GET of a public file). A 502 or a 400 is not a 500, the one status app.js logs, so a fault on the server — GSTN refusing the
// requests of a host, a layout that changed — would otherwise show only as a sentence on someone's screen. Each fact: one line, 300
// characters at most.
function gaHsnLog(code, what, facts = {}) {
  const said = Object.entries(facts).filter(([, value]) => value != null && value !== '')
    .map(([key, value]) => `${key}: ${String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300)}`);
  console.error(`[ga-hsn] ${code} ${what}${said.length ? ` | ${said.join(' | ')}` : ''}`);
}
// An error in words: its name and message, and its cause's code and message (Node's fetch says "fetch failed" and keeps the reason —
// ENOTFOUND, ECONNRESET, a certificate — in its cause).
function gaErrorText(e) {
  if (e == null || typeof e !== 'object') return String(e);
  const head = `${e.name || 'Error'}: ${e.message || ''}`.trim();
  const c = e.cause;
  const cause = c && typeof c === 'object' ? [c.code, c.message].filter(Boolean).join(': ') : c == null ? '' : String(c);
  return cause ? `${head} (cause ${cause})` : head;
}
const gaDownloadLog = facts => gaHsnLog('GA_HSN_DOWNLOAD_FAILED', "GSTN's file could not be downloaded", facts);

// GSTN's file: one GET, cut off after timeoutMs whether or not the fetch listens to its signal, read up to maxBytes, and refused unless it
// is an Excel workbook (a zip). Any failure, a slow answer, an oversized or a wrong file is GA_HSN_DOWNLOAD_FAILED, whose sentence points
// at the upload, and is said in the server's log first (gaHsnLog). Called with no transaction open.
export async function gaHsnDownload({ fetchImpl = fetch, timeoutMs = 20000, maxBytes = GA_HSN_DOWNLOAD_MAX_BYTES } = {}) {
  const controller = new AbortController();
  let timer;
  const late = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      gaDownloadLog({ error: `no answer within ${timeoutMs} ms`, url: GA_HSN_SOURCE_URL });
      reject(gaDownloadFailed());
    }, timeoutMs);
  });
  try {
    return await Promise.race([gaHsnFetch(fetchImpl, controller.signal, maxBytes), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function gaHsnFetch(fetchImpl, signal, maxBytes) {
  // The refusal, logged first — unless the timeout has fired, which said so already, and this is the fetch giving up after it.
  const fail = (facts, refusal = gaDownloadFailed()) => {
    if (!signal.aborted) gaDownloadLog(facts);
    return refusal;
  };
  let res;
  try { res = await fetchImpl(GA_HSN_SOURCE_URL, { signal, redirect: 'follow' }); } catch (e) { throw fail({ error: gaErrorText(e), url: GA_HSN_SOURCE_URL }); }
  const header = name => {
    const value = typeof res?.headers?.get === 'function' ? res.headers.get(name) : null;
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  };
  const url = typeof res?.url === 'string' && res.url ? res.url : GA_HSN_SOURCE_URL;
  if (!res || !res.ok) {
    throw fail({ status: res ? res.status : 'no answer', type: header('content-type'), bytes: header('content-length'), url });
  }
  const declared = Number(header('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw fail({ error: `larger than ${gaSizeText(maxBytes)}`, type: header('content-type'), bytes: `${declared} (declared)`, url }, gaDownloadTooBig(maxBytes));
  }
  let buffer;
  try { buffer = await gaReadCapped(res, maxBytes); } catch (e) {
    throw e?.body?.code ? fail({ error: `larger than ${gaSizeText(maxBytes)}`, bytes: `more than ${maxBytes}`, url }, e)
      : fail({ error: gaErrorText(e), url });
  }
  if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b || buffer[2] !== 0x03 || buffer[3] !== 0x04) {
    throw fail({ error: 'not an Excel file (no zip signature)', status: res.status, type: header('content-type'), bytes: buffer.length, url },
      gaError(502, 'GA_HSN_DOWNLOAD_FAILED', `What came from GSTN is not an Excel file (its site may be down for maintenance), so nothing was read. ${GA_HSN_HOW}`));
  }
  return { buffer, url, lastModified: header('last-modified'), etag: header('etag') };
}

async function gaReadCapped(res, maxBytes) {
  const reader = typeof res.body?.getReader === 'function' ? res.body.getReader() : null;
  if (!reader) {
    const whole = Buffer.from(await res.arrayBuffer());
    if (whole.length > maxBytes) throw gaDownloadTooBig(maxBytes);
    return whole;
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value);
    total += chunk.length;
    if (total > maxBytes) {
      Promise.resolve().then(() => reader.cancel?.()).catch(() => {});
      throw gaDownloadTooBig(maxBytes);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

// ── The upload ─────────────────────────────────────────────────────────────────────────────────────────────────────

const GA_HSN_UPLOAD_TOO_BIG = "That file is larger than 3 MB. GSTN's HSN/SAC file is about 0.7 MB: upload HSN_SAC.xlsx as it came from the GST portal.";

// The file a person uploads, as General Accounting's uploads send one (POST /general-accounting/documents): its bytes as base64 text in
// JSON (a data: URL's prefix allowed), with its name. At most GA_HSN_UPLOAD_MAX_BYTES (3 MB: what the path's 4 MB of JSON carries).
export function gaHsnUploadOf(body) {
  const b = body !== null && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const text = b.content_base64;
  if (typeof text !== 'string' || !text) throw gaBad('Send the file as base64 text.', 'content_base64');
  const clean = text.replace(/^data:[^,]*;base64,/, '').replace(/\s+/g, '');
  if (clean.length > Math.ceil(GA_HSN_UPLOAD_MAX_BYTES / 3) * 4 + 4) throw gaBad(GA_HSN_UPLOAD_TOO_BIG, 'content_base64');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) throw gaBad("That file didn't arrive whole. Send it again.", 'content_base64');
  const buffer = Buffer.from(clean, 'base64');
  if (!buffer.length) throw gaBad('That file is empty.', 'content_base64');
  if (buffer.length > GA_HSN_UPLOAD_MAX_BYTES) throw gaBad(GA_HSN_UPLOAD_TOO_BIG, 'content_base64');
  return { buffer, source: 'upload', url: null, lastModified: null, etag: null, fileName: gaHsnFileName(b.file_name) };
}

function gaHsnFileName(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') throw gaBad('A file name is text.', 'file_name');
  const base = value.split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  if (base.length > 255) throw gaBad('A file name is 255 characters at most.', 'file_name');
  return base || null;
}

// ── Reading GSTN's workbook ────────────────────────────────────────────────────────────────────────────────────────

const GA_HSN_SHEETS = Object.freeze([
  Object.freeze({ sheet: 'HSN_MSTR', code: 'HSN_CD', text: 'HSN_Description', kind: 'goods' }),
  Object.freeze({ sheet: 'SAC_MSTR', code: 'SAC_CD', text: 'SAC_Description', kind: 'services' }),
]);
const GA_HSN_HEADER_ROWS = 10;      // the header is looked for in the first ten rows of a sheet

// A cell's value as text: a number as its digits (SAC codes are stored as numbers), rich text joined, a formula's result, a hyperlink's
// text. A formula whose result is an error is text Excel took for a formula: GSTN's file holds one, "--- LUNGI" typed into a cell, which
// Excel keeps as the formula =--- LUNGI (#NAME?), and the text that was typed is the formula's. A date, a flag or an error is no text.
const gaHsnTypedAsFormula = value => value !== null && typeof value === 'object' && typeof value.formula === 'string' && value.formula.trim() !== ''
  && value.result !== null && typeof value.result === 'object' && 'error' in value.result;
export function gaHsnCellText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value !== 'object' || value instanceof Date) return '';
  if (Array.isArray(value.richText)) return value.richText.map(part => (typeof part?.text === 'string' ? part.text : '')).join('');
  if (gaHsnTypedAsFormula(value)) return value.formula.replace(/^=/, '');
  if ('result' in value) return gaHsnCellText(value.result);
  if (typeof value.text === 'string') return value.text;
  return '';
}

// A code as GSTN wrote it, cleaned: every space taken out, and a code of an odd number of digits given back the leading zero it lost
// (GSTN's codes are 2, 4, 6 or 8 digits). null for anything that is no code.
export function gaHsnCleanCode(raw) {
  const digits = gaHsnCellText(raw).replace(/\s+/g, '');
  if (!/^[0-9]{1,8}$/.test(digits)) return null;
  return digits.length % 2 ? `0${digits}` : digits;
}

// A description as GSTN wrote it, cleaned: Excel's escaped carriage return (_x000D_) and every control character a space, each ~ between
// a chapter's words and a heading's a " — ", every run of spaces one, trimmed. '' for nothing.
export function gaHsnCleanText(raw) {
  let text = gaHsnCellText(raw);
  if (typeof text.toWellFormed === 'function') text = text.toWellFormed();
  return text
    .replace(/_x000[9ad]_/gi, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .split('~')
    .map(part => part.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' — ');
}

const gaHeaderKey = value => gaHsnCellText(value).toUpperCase().replace(/[^A-Z0-9]/g, '');

function gaHsnProblems() {
  const list = [];
  let more = 0;
  return {
    add(text) { if (list.length < GA_HSN_PROBLEMS_MAX) list.push(text); else more += 1; },
    done: () => (more ? [...list, `…and ${more} more like these.`] : list),
  };
}

// The header row of a sheet (the first of its first ten rows that names the code column) and the columns of the code and the description.
function gaHsnHeader(ws, spec) {
  const codeKey = gaHeaderKey(spec.code);
  const textKey = gaHeaderKey(spec.text);
  for (let n = 1; n <= Math.min(GA_HSN_HEADER_ROWS, ws.rowCount); n += 1) {
    let code = null;
    let text = null;
    ws.getRow(n).eachCell({ includeEmpty: false }, (cell, col) => {
      const key = gaHeaderKey(cell.value);
      if (key === codeKey && code == null) code = col;
      else if (key === textKey && text == null) text = col;
    });
    if (code != null) return { row: n, code, text };
  }
  return { row: 0, code: null, text: null };
}

function gaHsnRepairText(written) {
  const how = [];
  if (/\s/.test(written)) how.push('a space taken out');
  if (written.replace(/\s+/g, '').length % 2) how.push('its leading zero given back');
  return how.join(' and ');
}

function gaHsnTake(kept, problems, where, rawCode, rawText, spec) {
  const written = gaHsnCellText(rawCode).trim();
  const description = gaHsnCleanText(rawText);
  if (!written && !description) return;
  if (!written) { problems.add(`${where} has a description but no code: left out.`); return; }
  const code = gaHsnCleanCode(written);
  if (!code) { problems.add(`${where}: "${gaShown(written)}" is not a code of 2 to 8 digits: left out.`); return; }
  if (!description) { problems.add(`${where}: ${code} has no description: left out.`); return; }
  const repaired = code !== written;
  if (repaired) problems.add(`${where}: "${gaShown(written)}" read as ${code} (${gaHsnRepairText(written)}).`);
  if (gaHsnTypedAsFormula(rawText)) problems.add(`${where}: ${code}'s description was saved in Excel as a formula ("${gaShown(rawText.formula)}"): read as that text.`);
  const kind = gaHsnKind(code);
  if (kind !== spec.kind) {
    problems.add(`${where}: ${code} is on ${spec.sheet}, but ${kind === 'services' ? 'a code of chapter 99 is a service (SAC)' : 'only codes of chapter 99 are services (SAC)'}: kept as ${kind}.`);
  }
  const row = { code, kind, description, where, repaired };
  const first = kept.get(code);
  if (!first) { kept.set(code, row); return; }
  const keep = first.repaired && !repaired ? row : first;
  kept.set(code, keep);
  problems.add(`${code} is in the file twice (${first.where} and ${where}): kept ${keep.where}, left out ${keep === row ? first.where : where}.`);
}

// exceljs, loaded when a file is read. OUTSIDE the parse's try (final review, 2026-11-21): a module that will not load — a bundle that
// dropped it, the trap this project has met on Vercel — is the server's fault, passed on as itself (the route makes it a 500, which
// app.js logs), never "That file could not be read as an Excel workbook". A test hands in its own loader (loadExcel).
const gaHsnExcel = async () => (await import('exceljs')).default;

// GSTN's workbook, read: the sheets HSN_MSTR and SAC_MSTR found by name and their code and description columns by header, wherever they
// stand; every code cleaned, every description cleaned, each code once. goods and services are sorted by code; problems says, in plain
// words, every row left out, every code repaired, every code found twice — and, for a file that is no list of GSTN's, why. cause is that
// why for the server's log, from the layout alone (a sheet or a column missing, or the workbook's own error) and never a cell: null when
// the layout was GSTN's.
export async function gaHsnParseWorkbook(buffer, { loadExcel = gaHsnExcel } = {}) {
  const ExcelJS = await loadExcel();
  const workbook = new ExcelJS.Workbook();
  const problems = gaHsnProblems();
  try {
    await workbook.xlsx.load(buffer);
  } catch (e) {
    return { goods: [], services: [], problems: ['That file could not be read as an Excel workbook (.xlsx). Upload HSN_SAC.xlsx as it came from the GST portal.'],
      cause: `the workbook could not be read: ${gaErrorText(e)}` };
  }
  const layout = [];
  const kept = new Map();
  for (const spec of GA_HSN_SHEETS) {
    const ws = workbook.worksheets.find(w => gaHeaderKey(w.name) === gaHeaderKey(spec.sheet));
    if (!ws) {
      problems.add(`The file has no sheet named ${spec.sheet}, so it is not GSTN's HSN/SAC list.`);
      layout.push(`no sheet named ${spec.sheet}`);
      continue;
    }
    const head = gaHsnHeader(ws, spec);
    if (head.code == null) {
      problems.add(`The sheet ${spec.sheet} has no ${spec.code} column, so its codes cannot be read.`);
      layout.push(`${spec.sheet} has no ${spec.code} column`);
      continue;
    }
    if (head.text == null) {
      problems.add(`The sheet ${spec.sheet} has no ${spec.text} column, so its descriptions cannot be read.`);
      layout.push(`${spec.sheet} has no ${spec.text} column`);
      continue;
    }
    ws.eachRow({ includeEmpty: false }, (row, n) => {
      if (n > head.row) gaHsnTake(kept, problems, `${spec.sheet} row ${n}`, row.getCell(head.code).value, row.getCell(head.text).value, spec);
    });
  }
  const rows = [...kept.values()].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  const of = kind => rows.filter(r => r.kind === kind).map(r => ({ code: r.code, description: r.description }));
  return { goods: of('goods'), services: of('services'), problems: problems.done(), cause: layout.length ? layout.join('; ') : null };
}

// ── What a file changes ────────────────────────────────────────────────────────────────────────────────────────────

// A file against the list in use (current: { code, kind, description, active } rows): the codes it adds, the descriptions it changes, the
// codes it no longer has (active ones only: a code made inactive by an earlier file is not gone again), the codes it brings back (inactive,
// in it again), and the counts. Pure.
export function gaHsnDiff(current, parsed) {
  const now = new Map();
  for (const r of Array.isArray(current) ? current : []) now.set(r.code, r);
  const goods = Array.isArray(parsed?.goods) ? parsed.goods : [];
  const services = Array.isArray(parsed?.services) ? parsed.services : [];
  const incoming = [...goods.map(r => ({ code: r.code, description: r.description, kind: 'goods' })),
    ...services.map(r => ({ code: r.code, description: r.description, kind: 'services' }))];
  const seen = new Set();
  const added = [];
  const changed = [];
  const back = [];
  let unchanged = 0;
  for (const r of incoming) {
    seen.add(r.code);
    const was = now.get(r.code);
    if (!was) { added.push(r); continue; }
    const renamed = was.description !== r.description;
    if (renamed) changed.push({ code: r.code, from: was.description, to: r.description });
    if (was.active === false) back.push(r.code);
    else if (!renamed) unchanged += 1;
  }
  const gone = [...now.values()].filter(r => r.active !== false && !seen.has(r.code)).map(r => r.code)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    added, changed, gone, back,
    counts: {
      added: added.length, added_goods: added.filter(r => r.kind === 'goods').length, added_services: added.filter(r => r.kind === 'services').length,
      changed: changed.length, gone: gone.length, back: back.length, unchanged, goods: goods.length, services: services.length,
    },
  };
}

// The diff as a load keeps it (Ruling P7): the codes added, gone and back as codes, the changes with their texts, the counts, up to
// GA_HSN_SAMPLES samples of each with their descriptions, and what reading the file noted. The parsed rows themselves sit in rows, while
// the load waits.
function gaHsnStoredDiff(diff, current, rows, problems) {
  const was = new Map(current.map(r => [r.code, r.description]));
  const comes = new Map(rows.map(r => [r.code, r.description]));
  const some = list => list.slice(0, GA_HSN_SAMPLES);
  return {
    added: diff.added.map(r => r.code), changed: diff.changed, gone: diff.gone, back: diff.back, counts: diff.counts,
    samples: {
      added: some(diff.added).map(r => ({ code: r.code, kind: r.kind, description: r.description })),
      changed: some(diff.changed),
      gone: some(diff.gone).map(code => ({ code, description: was.get(code) ?? '' })),
      back: some(diff.back).map(code => ({ code, description: comes.get(code) ?? '' })),
    },
    problems,
  };
}

// ── The loads ──────────────────────────────────────────────────────────────────────────────────────────────────────

const LOAD_COLS = `id, book_id, source, source_url, last_modified, etag, sha256, goods_count, services_count, status, created_by, created_at,
  decided_by, decided_at, decided_reason`;
// A load as a screen reads it: what it changes in counts, samples and problems, never the lists (some 22,000 codes on a first file).
const LOAD_VIEW = `${LOAD_COLS}, (diff - ARRAY['added', 'changed', 'gone', 'back']) AS diff`;

const gaHsnLock = oc => oc('SELECT pg_advisory_xact_lock($1::int, $2::int)', [GA_HSN_LOCK, 0]);
const gaHsnCurrent = async rd => (await rd(`SELECT ${LOAD_COLS} FROM ga_hsn_directory_loads WHERE status = 'applied'
  ORDER BY decided_at DESC, id DESC LIMIT 1`))[0] ?? null;

// Books kept apart (final review, 2026-11-21). The list is every book's, but a load's people belong to the book they acted from: who checked
// a file (created_by) to the load's book, who applied it or set it aside (decided_by) and why (decided_reason) to the book whose person
// pressed — its audit row's book, since a load records only the first. A load as a book's screens see it says the name and the reason only
// to that book; to any other, checked_here / decided_here are false and the names null ("from another book" on the panel). No answer
// carries a load's book_id. decidedIn: the book the decision was pressed from (null while the load waits).
function gaHsnLoadFor(load, bookId, decidedIn) {
  if (!load) return null;
  const { book_id: checkedIn, created_by: checker, decided_by: decider, decided_reason: reason, ...rest } = load;
  const checkedHere = checkedIn === bookId;
  const decidedHere = load.decided_at != null && decidedIn === bookId;
  return {
    ...rest,
    checked_here: checkedHere, created_by: checkedHere ? checker : null,
    decided_here: decidedHere, decided_by: decidedHere ? decider : null, decided_reason: decidedHere ? reason : null,
  };
}
// The book whose person applied or set aside a load: its decision's audit row (gaHsnApply, gaHsnSetAside write it in the presser's book).
const gaHsnDecidedIn = async (rd, load) => (load?.decided_at == null ? null
  : (await rd(`SELECT book_id FROM ga_audit_log WHERE entity = 'hsn_directory' AND entity_id = $1 AND action IN ('apply', 'discard')
      ORDER BY id DESC LIMIT 1`, [load.id]))[0]?.book_id ?? null);
// The file the list comes from, as a code field shows it: what identifies GSTN's file — where it came from, the Last-Modified it carried,
// when it was read and when applied — and nothing of who did either, from which book, or why.
const gaHsnFileFacts = load => (load ? {
  source: load.source, source_url: load.source_url, last_modified: load.last_modified, created_at: load.created_at, decided_at: load.decided_at,
} : null);

function gaHsnFileOf(file) {
  if (!file || !Buffer.isBuffer(file.buffer) || !file.buffer.length) throw new Error('gaHsnCheck needs the file: { buffer, source, url, lastModified, etag }');
  if (!['download', 'upload'].includes(file.source)) throw new Error(`A file of the HSN/SAC list is a download or an upload, not ${JSON.stringify(file.source)}`);
  const text = (value, max) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);
  return { buffer: file.buffer, source: file.source, url: text(file.url, 500), lastModified: text(file.lastModified, 100), etag: text(file.etag, 200),
    fileName: text(file.fileName, 255) };
}

async function gaHsnSetAside(qc, oc, { bookId, by, load, reason }) {
  const after = await oc(`UPDATE ga_hsn_directory_loads SET status = 'discarded', rows = NULL, decided_by_id = $2, decided_by = $3, decided_at = now(),
      decided_reason = $4 WHERE id = $1 RETURNING ${LOAD_VIEW}`, [load.id, by.id, by.name, reason]);
  await gaAudit(qc, { bookId, entity: 'hsn_directory', entityId: load.id, action: 'discard', userId: by.id, userName: by.name, reason,
    before: { status: 'pending', sha256: load.sha256 }, after: { status: 'discarded', sha256: load.sha256 } });
  return after;
}

async function gaHsnPendingOf(oc, loadId) {
  const load = Number.isSafeInteger(loadId) ? await oc(`SELECT ${LOAD_VIEW} FROM ga_hsn_directory_loads WHERE id = $1 FOR UPDATE`, [loadId]) : null;
  if (!load) throw gaError(404, 'GA_NOT_FOUND');
  if (load.status !== 'pending') {
    throw gaError(409, 'GA_CHANGED', load.status === 'applied' ? "That file of GSTN's list is applied already."
      : "That file of GSTN's list was set aside. Check for a new list, or upload the file, to bring it back.");
  }
  return load;
}

// A file of GSTN's list, checked: inside the caller's transaction, after the advisory lock, so a second check waits for the first and then
// finds what it recorded. Ruling P5a (refining P5): the file that waits, checked again, is answered as it is; the file in use (the SHA-256
// of the newest applied) is up to date and leaves a waiting file alone — a colleague's Check never throws a reviewer's newer file away;
// only a file that is neither sets the waiting one aside ("A newer file was checked.") and is recorded as pending, with what it changes and
// its rows. A file that is no list of GSTN's (no codes of goods, or none of services: a list that would make every one of them inactive) is
// refused before anything is touched, and the transaction leaves everything as it was.
export async function gaHsnCheck(qc, oc, { bookId, actor, file, loadExcel }) {
  const by = gaHsnActor(actor);
  const f = gaHsnFileOf(file);
  const sha256 = crypto.createHash('sha256').update(f.buffer).digest('hex');
  const facts = { source: f.source, source_url: f.url, last_modified: f.lastModified, etag: f.etag, sha256, file_name: f.fileName };
  await gaHsnLock(oc);
  const pending = await oc(`SELECT ${LOAD_VIEW} FROM ga_hsn_directory_loads WHERE status = 'pending' FOR UPDATE`);
  if (pending && pending.sha256 === sha256) {
    await gaAudit(qc, { bookId, entity: 'hsn_directory', entityId: pending.id, action: 'check', userId: by.id, userName: by.name,
      after: { result: 'pending', ...facts } });
    return { status: 'pending', load: gaHsnLoadFor(pending, bookId, null), set_aside: null };
  }
  const current = await gaHsnCurrent(qc);
  if (current && current.sha256 === sha256) {
    await gaAudit(qc, { bookId, entity: 'hsn_directory', entityId: current.id, action: 'check', userId: by.id, userName: by.name,
      after: { result: 'up_to_date', ...facts, waiting: pending ? pending.id : null } });
    return { status: 'up_to_date', load: gaHsnLoadFor(current, bookId, await gaHsnDecidedIn(qc, current)), set_aside: null, waiting: pending ? pending.id : null };
  }
  const parsed = await gaHsnParseWorkbook(f.buffer, loadExcel ? { loadExcel } : undefined);
  if (!parsed.goods.length || !parsed.services.length) {
    gaHsnLog('GA_HSN_BAD_FILE', "a file did not read as GSTN's HSN/SAC list", { source: f.source, url: f.url, bytes: f.buffer.length,
      goods: parsed.goods.length, services: parsed.services.length, problems: parsed.problems.length, cause: parsed.cause });
    throw gaError(400, 'GA_HSN_BAD_FILE', f.source === 'download'
      ? "GSTN's file did not read as its HSN/SAC list (the sheets HSN_MSTR and SAC_MSTR, each with its codes and descriptions), so nothing was changed. Its layout may have changed: tell the MD."
      : undefined, { problems: parsed.problems.slice(0, 20) });
  }
  if (pending) await gaHsnSetAside(qc, oc, { bookId, by, load: pending, reason: GA_HSN_NEWER });
  const now = await qc('SELECT code, kind, description, active FROM ga_hsn_directory');
  const diff = gaHsnDiff(now, parsed);
  const rows = [...parsed.goods.map(r => ({ code: r.code, kind: 'goods', description: r.description })),
    ...parsed.services.map(r => ({ code: r.code, kind: 'services', description: r.description }))];
  const load = await oc(
    `INSERT INTO ga_hsn_directory_loads (book_id, source, source_url, last_modified, etag, sha256, goods_count, services_count, status, diff, rows,
       created_by_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9::jsonb, $10::jsonb, $11, $12) RETURNING ${LOAD_VIEW}`,
    [bookId, f.source, f.url, f.lastModified, f.etag, sha256, parsed.goods.length, parsed.services.length,
      JSON.stringify(gaHsnStoredDiff(diff, now, rows, parsed.problems)), JSON.stringify(rows), by.id, by.name]);
  await gaAudit(qc, { bookId, entity: 'hsn_directory', entityId: load.id, action: 'check', userId: by.id, userName: by.name,
    after: { result: 'pending', ...facts, counts: diff.counts } });
  return { status: 'pending', load: gaHsnLoadFor(load, bookId, null), set_aside: pending ? pending.id : null };
}

// The file that waits, written into the list in one transaction, from its own rows: the codes it no longer has made inactive (never
// deleted), the descriptions it changes rewritten, the codes it brings back active again, the codes it adds inserted; then the load marked
// applied and its rows let go. What it did is counted from what the statements did, not from the review.
const GA_HSN_INCOMING = `WITH incoming AS MATERIALIZED (
    SELECT i.code, i.kind, i.description FROM ga_hsn_directory_loads l, jsonb_to_recordset(l.rows) AS i(code text, kind text, description text)
     WHERE l.id = $1)`;
export async function gaHsnApply(qc, oc, { bookId, actor, loadId }) {
  const by = gaHsnActor(actor);
  await gaHsnLock(oc);
  const load = await gaHsnPendingOf(oc, loadId);
  const gone = await qc(`${GA_HSN_INCOMING}
    UPDATE ga_hsn_directory d SET active = false, changed_load_id = $1
     WHERE d.active AND NOT EXISTS (SELECT 1 FROM incoming i WHERE i.code = d.code)
    RETURNING d.code`, [load.id]);
  const moved = await oc(`${GA_HSN_INCOMING}
    SELECT COUNT(*) FILTER (WHERE d.description IS DISTINCT FROM i.description)::int AS changed, COUNT(*) FILTER (WHERE NOT d.active)::int AS back
      FROM ga_hsn_directory d JOIN incoming i ON i.code = d.code`, [load.id]);
  await qc(`${GA_HSN_INCOMING}
    UPDATE ga_hsn_directory d SET description = i.description, kind = i.kind, active = true, changed_load_id = $1
      FROM incoming i
     WHERE d.code = i.code AND (d.description IS DISTINCT FROM i.description OR d.kind IS DISTINCT FROM i.kind OR NOT d.active)`, [load.id]);
  const added = await oc(`${GA_HSN_INCOMING},
    inserted AS (INSERT INTO ga_hsn_directory (code, kind, description, active, added_load_id)
                 SELECT i.code, i.kind, i.description, true, $1 FROM incoming i ORDER BY i.code
                 ON CONFLICT (code) DO NOTHING
                 RETURNING 1)
    SELECT COUNT(*)::int AS n FROM inserted`, [load.id]);
  const counts = { added: added.n, changed: moved.changed, back: moved.back, gone: gone.length };
  const applied = await oc(`UPDATE ga_hsn_directory_loads SET status = 'applied', rows = NULL, decided_by_id = $2, decided_by = $3, decided_at = now()
     WHERE id = $1 RETURNING ${LOAD_VIEW}`, [load.id, by.id, by.name]);
  await gaAudit(qc, { bookId, entity: 'hsn_directory', entityId: load.id, action: 'apply', userId: by.id, userName: by.name,
    before: { status: 'pending' },
    after: { status: 'applied', source: applied.source, last_modified: applied.last_modified, sha256: applied.sha256, counts } });
  return { load: gaHsnLoadFor(applied, bookId, bookId), counts };
}

// The file that waits, set aside by a person (reason: their words, if any).
export async function gaHsnDiscard(qc, oc, { bookId, actor, loadId, reason = null }) {
  const by = gaHsnActor(actor);
  if (reason != null && typeof reason !== 'string') throw gaBad('A reason is text.', 'reason');
  const why = typeof reason === 'string' ? reason.replace(/\s+/g, ' ').trim() || null : null;
  if (why && why.length > 200) throw gaBad('That is too long: 200 characters at most.', 'reason');
  await gaHsnLock(oc);
  const load = await gaHsnPendingOf(oc, loadId);
  return { load: gaHsnLoadFor(await gaHsnSetAside(qc, oc, { bookId, by, load, reason: why }), bookId, bookId) };
}

// ── Reading the list ───────────────────────────────────────────────────────────────────────────────────────────────

const ENTRY_COLS = 'code, kind, description, active';
const GA_HSN_LIMIT = 30;
const GA_HSN_LIMIT_MAX = 100;

// What typed text finds (rd: the pool's q, or a transaction's qc). Digits: the code itself (exact), its 2-, 4- and 6-digit headings that
// are in the list, and the codes that start with it (itself left out, up to `limit`). Words: the codes whose description holds every word,
// in any case (up to `limit`, active ones first). An inactive code is found all the same, marked active: false. `file` is the file the
// list comes from (none: no list is loaded yet). `more` says a list was cut at the limit.
export async function gaHsnLookup(rd, text, { limit = GA_HSN_LIMIT } = {}) {
  const max = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, GA_HSN_LIMIT_MAX) : GA_HSN_LIMIT;
  const query = gaHsnQuery(text);
  const out = { query, file: gaHsnFileFacts(await gaHsnCurrent(rd)), exact: null, headings: [], under: [], matches: [], more: { under: false, matches: false } };
  if (!query) return out;
  if (query.code) {
    const found = await rd(`SELECT ${ENTRY_COLS} FROM ga_hsn_directory WHERE code = ANY($1::text[]) ORDER BY length(code), code`,
      [[query.code, ...gaHsnHeadingCodes(query.code)]]);
    out.exact = found.find(r => r.code === query.code) ?? null;
    out.headings = found.filter(r => r.code !== query.code);
    const under = await rd(`SELECT ${ENTRY_COLS} FROM ga_hsn_directory WHERE code LIKE $1 AND code <> $2 ORDER BY code LIMIT $3`,
      [`${query.code}%`, query.code, max + 1]);
    out.under = under.slice(0, max);
    out.more.under = under.length > max;
    return out;
  }
  const like = query.words.map(word => `%${word.replace(/[\\%_]/g, c => `\\${c}`)}%`);
  const matches = await rd(`SELECT ${ENTRY_COLS} FROM ga_hsn_directory WHERE ${like.map((_, i) => `description ILIKE $${i + 1}`).join(' AND ')}
     ORDER BY active DESC, code LIMIT $${like.length + 1}`, [...like, max + 1]);
  out.matches = matches.slice(0, max);
  out.more.matches = matches.length > max;
  return out;
}

// The HSN/SAC panel's head, for the book whose panel it is: the file in use (the newest applied), the file waiting for review with what it
// changes (counts, samples, problems), and how many codes the list holds — active goods and services, and the inactive ones it keeps. Who
// checked and who applied a file is said only to the book it was done from (gaHsnLoadFor).
export async function gaHsnStatus(rd, { bookId } = {}) {
  if (!Number.isSafeInteger(bookId)) throw new Error('gaHsnStatus needs the book whose panel it is: { bookId }');
  const current = await gaHsnCurrent(rd);
  const pending = (await rd(`SELECT ${LOAD_VIEW} FROM ga_hsn_directory_loads WHERE status = 'pending'`))[0] ?? null;
  const counts = (await rd(`SELECT COUNT(*) FILTER (WHERE active AND kind = 'goods')::int AS goods,
       COUNT(*) FILTER (WHERE active AND kind = 'services')::int AS services, COUNT(*) FILTER (WHERE NOT active)::int AS inactive
      FROM ga_hsn_directory`))[0];
  return {
    current: gaHsnLoadFor(current, bookId, await gaHsnDecidedIn(rd, current)),
    pending: gaHsnLoadFor(pending, bookId, null),
    counts: { goods: counts?.goods ?? 0, services: counts?.services ?? 0, inactive: counts?.inactive ?? 0 },
  };
}
