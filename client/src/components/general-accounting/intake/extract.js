// Reading a document in the person's own browser (design 2026-11-20 §8.8, §11: no data leaves the machine; "AI extraction — Not
// connected"). A text PDF is read from its text layer (pdf.js); a scanned PDF or a picture is read by Tesseract — the very OCR the
// purchase-order import runs (lib/ocrScan.js: its ocrPdf for PDFs, and the same worker, core and language files under /tesseract and
// /tessdata for pictures), so the bundle carries one copy of each engine, fetched only when a document needs it. What comes out is
// lines of text with their cells (lib/general-accounting/intake.js gaIntakeLinesFromItems / gaIntakeLinesFromWords), which gaIntakeRead
// turns into the fields with their confidence and source.
//
// Browser-only (pdf.js, canvas, a Web Worker): nothing here runs on the server. The demo seed reads the sample on the server with the
// server's pdf.js and the same two functions of intake.js, so a reading there and here are the same.
import { gaIntakeLinesFromItems, gaIntakeLinesFromWords, gaIntakeRead } from '../../../lib/general-accounting/intake.js';

// The OCR engine's files, exactly the purchase-order import's (lib/ocrScan.js TESS_PATHS).
const TESS_PATHS = { workerPath: '/tesseract/worker.min.js', corePath: '/tesseract', langPath: '/tessdata' };
// A page with fewer characters of text than this is taken for a scan and read by OCR.
const SCAN_BELOW = 40;

let pdfjsPromise;
async function loadPdfjs() {
  pdfjsPromise ||= (async () => {
    const pdfjs = await import('pdfjs-dist/build/pdf.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/build/pdf.worker.mjs?url')).default;
    return pdfjs;
  })();
  return pdfjsPromise;
}

// The text runs of a PDF's text layer: { items: [{ page, str, x, y, w }], pages }.
async function pdfText(buffer) {
  const pdfjs = await loadPdfjs();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer.slice(0)) }).promise;
  try {
    const items = [];
    for (let p = 1; p <= doc.numPages; p += 1) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      for (const it of content.items) {
        if (String(it.str ?? '').trim()) items.push({ page: p, str: it.str, x: it.transform[4], y: it.transform[5], w: it.width || 0 });
      }
      page.cleanup();
    }
    return { items, pages: doc.numPages };
  } finally {
    doc.destroy?.();
  }
}

// Tesseract's words of one picture, as the PO import collects them (lib/ocrScan.js collectWords).
function wordsOf(data) {
  const out = [];
  for (const b of data?.blocks ?? []) {
    for (const p of b.paragraphs ?? []) {
      for (const l of p.lines ?? []) {
        for (const w of l.words ?? []) if (String(w.text ?? '').trim()) out.push({ text: w.text, x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1 });
      }
    }
  }
  return out;
}

async function pictureWords(blob, onProgress) {
  const { createWorker, OEM, PSM } = await import('tesseract.js');
  onProgress?.({ phase: 'reading', page: 1, pages: 1 });
  const worker = await createWorker('eng', OEM.LSTM_ONLY, TESS_PATHS);
  try {
    await worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO, preserve_interword_spaces: '1' });
    const { data } = await worker.recognize(blob, {}, { text: true, blocks: true });
    return wordsOf(data);
  } finally {
    await worker.terminate();
  }
}

// Read a document: { engine: 'pdf_text' | 'ocr', pages, text_chars, fields, warnings }, the body of PUT …/extraction. `mime` says what it
// is; `onProgress({ phase, page, pages })` hears the OCR's steps (a scan takes some seconds a page). `ownGstins` / `ownNames` are the
// book's own (never taken for the party's), `states` the GST states by code.
export async function gaReadInBrowser(blob, { mime, onProgress = null, ownGstins = [], ownNames = [], states = null } = {}) {
  let engine;
  let pages;
  let count;
  if (mime === 'application/pdf') {
    const buffer = await blob.arrayBuffer();
    onProgress?.({ phase: 'text', page: 0, pages: 0 });
    const text = await pdfText(buffer);
    const chars = text.items.reduce((n, i) => n + String(i.str).trim().length, 0);
    count = text.pages;
    if (chars >= SCAN_BELOW * Math.max(1, text.pages)) {
      engine = 'pdf_text';
      pages = gaIntakeLinesFromItems(text.items);
    } else {
      engine = 'ocr';
      const { ocrPdf } = await import('../../../lib/ocrScan.js');
      const scanned = await ocrPdf(buffer, onProgress ?? (() => {}));
      pages = scanned.pages.map(p => gaIntakeLinesFromWords(p.words, p.page));
    }
  } else if (/^image\/(png|jpeg|webp|gif)$/.test(String(mime ?? ''))) {
    engine = 'ocr';
    count = 1;
    pages = [gaIntakeLinesFromWords(await pictureWords(blob, onProgress), 1)];
  } else {
    throw new Error('Only PDFs and pictures are read here.');
  }
  const read = gaIntakeRead(pages, { ownGstins, ownNames, states });
  return { engine, pages: count, text_chars: read.text_chars, fields: read.fields, warnings: read.warnings, lines: read.lines };
}

// ── Files ────────────────────────────────────────────────────────────────────────────────────

// A file as the upload sends it: its bytes as base64 (no data: prefix) and their SHA-256, worked out here so the server can tell a
// file that changed on its way. A browser without SubtleCrypto (an insecure origin) sends no checksum, and the server works it out.
export async function gaFileForUpload(file) {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  let sha256 = null;
  try {
    if (globalThis.crypto?.subtle) {
      const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', buffer));
      sha256 = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
    }
  } catch { sha256 = null; }
  return { content_base64: btoa(binary), sha256 };
}
