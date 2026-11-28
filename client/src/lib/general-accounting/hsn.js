// General Accounting — GSTN's HSN/SAC list (design docs/superpowers/specs/2026-11-21-ga-gateway-ledgers-hsn-incometax-design.md §D, plan Task 3):
// the small rules the code field, the HSN/SAC panel and the server's lookup share, so a code reads one way on both sides.
//
//   gaHsnKind(code)                   'services' for a code of chapter 99 (SAC), 'goods' for every other (HSN); null for what is no code
//   gaHsnHeadingCodes(code)           the 2-, 4- and 6-digit headings above a code: '48191010' → ['48', '4819', '481910']
//   gaHsnQuery(text)                  what typed text asks: { code } (digits; spaces, dots and dashes taken out), { words } (anything
//                                     with a letter), or null (under 2 characters, or neither)
//   gaHsnFileText(load)               "GSTN's file of 18 Nov 2026": the day the file carries (its Last-Modified), else the day it was
//                                     uploaded — India's day, whatever the browser's clock says
//   gaHsnSourceText(load)             "HSN/SAC list: GSTN, file of 18 Nov 2026": the source, acknowledged on screen (GSTN's terms)
//   gaHsnPickedText(text, official, picked)   what "What it covers" becomes when a code is picked: the official text when the field is
//                                     empty or still holds the official text it was last filled with; otherwise what the person wrote
//   gaHsnDiffText(counts)             what a file changes, in words; gaHsnAppliedText(counts), what an apply did
//
// Pure ESM, no React, no DOM, no imports: the server imports this file by relative path (ga-hsn-directory.js) and the browser bundles it as
// written. GSTN's file itself is never in the repository: it is downloaded on a person's press, or uploaded by that person.

// GSTN's file (sheets HSN_MSTR and SAC_MSTR: codes and descriptions, no rates), and the GST portal's own search, opened in a new tab and sent
// nothing (it has no public API: a captcha guards it, and GSTN's terms forbid scraping).
export const GA_HSN_SOURCE_URL = 'https://tutorial.gst.gov.in/downloads/HSN_SAC.xlsx';
export const GA_HSN_PORTAL_SEARCH = 'https://services.gst.gov.in/services/searchhsnsac';
// The upload's file, at most: what 4 MB of JSON carries as base64 (app.js gives the upload path 4 MB; Vercel refuses a body over 4.5 MB).
// GSTN's file is about 0.7 MB.
export const GA_HSN_UPLOAD_MAX_BYTES = 3 * 1024 * 1024;
// How long the code field waits after the last key before it asks.
export const GA_HSN_LOOKUP_DELAY_MS = 250;
// The table that announces a new list: every check, apply and set-aside changes a load. The directory itself carries no realtime ping
// (tables.js GA_UNANNOUNCED_TABLES): an apply writes some 22,000 rows of it in one transaction.
export const GA_HSN_TABLES = Object.freeze(['ga_hsn_directory_loads']);

const CODE = /^[0-9]{2,8}$/;

export function gaHsnKind(code) {
  if (typeof code !== 'string' || !CODE.test(code)) return null;
  return code.startsWith('99') ? 'services' : 'goods';
}

export const gaHsnKindLabel = kind => (kind === 'services' ? 'Services (SAC)' : kind === 'goods' ? 'Goods (HSN)' : '');

export function gaHsnHeadingCodes(code) {
  if (typeof code !== 'string' || !CODE.test(code)) return [];
  return [2, 4, 6].filter(n => n < code.length).map(n => code.slice(0, n));
}

const MAX_WORDS = 6;
export function gaHsnQuery(text) {
  if (typeof text !== 'string') return null;
  const typed = text.trim();
  if (typed.replace(/\s+/g, '').length < 2) return null;
  if (/\p{L}/u.test(typed)) {
    const words = typed.split(/[\s,;]+/).filter(Boolean).slice(0, MAX_WORDS);
    return words.length ? { words } : null;
  }
  if (/^[0-9][0-9\s.-]*$/.test(typed)) {
    const code = typed.replace(/[\s.-]+/g, '');
    return code.length >= 2 ? { code } : null;
  }
  return null;
}

// ── The file a list comes from ────────────────────────────────────────────────────────────────────────────────────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const IST_MS = 330 * 60 * 1000;
// An instant (an HTTP date, an ISO timestamp) as India's day, '18 Nov 2026'; null for anything that is no instant.
function gaIndiaDay(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return null;
  const d = new Date(at + IST_MS);
  return `${String(d.getUTCDate()).padStart(2, '0')} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

export const gaHsnFileDate = load => (load ? gaIndiaDay(load.last_modified) ?? gaIndiaDay(load.created_at) : null);

export function gaHsnFileText(load) {
  const day = gaHsnFileDate(load);
  return day ? `GSTN's file of ${day}` : "GSTN's file";
}

export function gaHsnSourceText(load) {
  const day = gaHsnFileDate(load);
  return day ? `HSN/SAC list: GSTN, file of ${day}` : 'HSN/SAC list: GSTN';
}

// Who brought a file in, and who applied it, as a book's panel says it (final review, 2026-11-21). The list is every book's, but its people
// are their own book's: the server sends a name, with checked_here / decided_here, only for what was done from the book asking; for anything
// done from another book the panel says so, with no name.
export function gaHsnCheckedByText(load) {
  const uploaded = load?.source === 'upload';
  if (!load?.checked_here) return `Checked from another book (${uploaded ? 'uploaded' : 'downloaded from GSTN'})`;
  const how = uploaded ? 'Uploaded' : 'Downloaded from GSTN';
  return load.created_by ? `${how} by ${load.created_by}` : how;
}

export function gaHsnAppliedByText(load) {
  if (!load?.decided_here) return 'applied from another book';
  return load.decided_by ? `applied by ${load.decided_by}` : 'applied';
}

// ── The code field's dialog ───────────────────────────────────────────────────────────────────────────────────────

// A picked text with no letter or digit fills nothing: GSTN's file gives twenty codes the bare description "-" (shown as GSTN wrote it).
export function gaHsnPickedText(text, official, picked) {
  const now = typeof text === 'string' ? text : '';
  if (typeof picked !== 'string' || !/[\p{L}\p{N}]/u.test(picked)) return now;
  return !now.trim() || (typeof official === 'string' && now === official) ? picked : now;
}

// ── What a file changes ───────────────────────────────────────────────────────────────────────────────────────────

export const gaHsnNumber = n => (Number.isFinite(n) ? Number(n).toLocaleString('en-IN') : '0');
const counted = (n, one, many) => `${gaHsnNumber(n)} ${n === 1 ? one : many}`;

export function gaHsnDiffText(counts) {
  if (!counts || typeof counts !== 'object') return '';
  const added = counts.added || 0;
  const changed = counts.changed || 0;
  const gone = counts.gone || 0;
  const back = counts.back || 0;
  if (added && !changed && !gone && !back && !counts.unchanged) {
    return `${counted(counts.added_goods || 0, 'goods code', 'goods codes')} and ${counted(counts.added_services || 0, 'service code', 'service codes')} to add`;
  }
  const parts = [];
  if (added) parts.push(`${counted(added, 'code', 'codes')} to add`);
  if (changed) parts.push(counted(changed, 'description changed', 'descriptions changed'));
  if (gone) parts.push(`${counted(gone, 'code', 'codes')} gone (kept, marked inactive)`);
  if (back) parts.push(`${counted(back, 'code', 'codes')} back`);
  return parts.length ? parts.join(' · ') : 'Nothing changes: every code and description is the same.';
}

// What an apply did ({ added, changed, back, gone }, as the server counted it), in words.
export function gaHsnAppliedText(counts) {
  if (!counts || typeof counts !== 'object') return '';
  const parts = [];
  if (counts.added) parts.push(`${counted(counts.added, 'code', 'codes')} added`);
  if (counts.changed) parts.push(counted(counts.changed, 'description changed', 'descriptions changed'));
  if (counts.gone) parts.push(`${counted(counts.gone, 'code', 'codes')} made inactive`);
  if (counts.back) parts.push(`${counted(counts.back, 'code', 'codes')} back`);
  return parts.length ? parts.join(' · ') : 'Nothing changed';
}
