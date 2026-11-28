// Small pieces the inbox and the migration screens share: chips for a status and a confidence, an amount in the books' way, a text
// that is a link, the file of an inbox document fetched with the login's token, the "AI extraction — Not connected" chip, and the
// guard that makes a screen's keys stand back while a dialog, a drawer or a picker's list is open over it.
import { auth } from '../../../api.js';
import { Chip } from '../SetupParts.jsx';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaIntakeConfidenceBand } from '../../../lib/general-accounting/intake.js';
import { gaOverlayOpen } from '../../../lib/general-accounting/hotkeys.js';

// A screen's bindings as useGaHotkeys gets them: each stands back while an overlay is open (hotkeys.js gaOverlayOpen), so the
// overlay's own keys and its Esc come first — Esc closes the drawer or the dialog instead of leaving the screen, and F10 does not
// save under an open question. The key bar and the action rail keep the plain list: they sit under the overlay while it is open,
// and a render that closes one still sees it in the page, which would leave them greyed.
export const gaScreenKeys = list => list.map(b => (b
  ? { ...b, when: () => !gaOverlayOpen() && (typeof b.when !== 'function' || Boolean(b.when())) }
  : b));

const DOC_STATUS = Object.freeze({
  new: ['Not read', 'amber'], extracted: ['Read', 'info'], reviewed: ['Drafted', 'good'], posted: ['Posted', 'good'],
  rejected: ['Rejected', 'muted'], archived: ['Archived', 'muted'],
});
export const DocStatus = ({ status }) => {
  const [label, tone] = Object.prototype.hasOwnProperty.call(DOC_STATUS, status) ? DOC_STATUS[status] : [status, 'neutral'];
  return <Chip tone={tone}>{label}</Chip>;
};

const ROW_STATUS = Object.freeze({
  ok: ['Ready', 'info'], error: ['Error', 'bad'], duplicate: ['Duplicate', 'amber'], skipped: ['Skipped', 'muted'], imported: ['Imported', 'good'],
});
export const RowStatus = ({ status }) => {
  const [label, tone] = Object.prototype.hasOwnProperty.call(ROW_STATUS, status) ? ROW_STATUS[status] : [status, 'neutral'];
  return <Chip tone={tone}>{label}</Chip>;
};

const BAND = Object.freeze({ high: ['Sure', 'good'], medium: ['Check', 'amber'], low: ['Unsure', 'bad'], none: ['—', 'muted'] });
export function Confidence({ value }) {
  const band = gaIntakeConfidenceBand(value);
  const [label, tone] = BAND[band];
  return <Chip tone={tone} title={typeof value === 'number' ? `${Math.round(value * 100)}% sure` : 'Not read'}>{label}{typeof value === 'number' ? ` ${Math.round(value * 100)}%` : ''}</Chip>;
}

export const Money = ({ paise, drcr = false, className = '' }) => (
  <span className={`whitespace-nowrap tabular-nums ${className}`}>{paise == null ? '—' : gaFormatINR(paise, { drcr })}</span>
);

export const LinkText = ({ onClick, children, title }) => (
  <button type="button" title={title} onClick={e => { e.stopPropagation(); onClick(); }} className="text-left font-semibold text-[#0064D2] hover:underline">{children}</button>
);

export const NotConnected = () => (
  <Chip tone="muted" title="Documents are read on this computer (pdf.js for text PDFs, Tesseract for scans and pictures). An AI reader needs a provider account and its key in the server's environment, set up under Integrations — until then it is not connected.">
    AI extraction — Not connected
  </Chip>
);

// An inbox document's file (GET …/intake/documents/:id/file), as a Blob.
export async function gaIntakeBlob(id) {
  const res = await fetch(`/api/general-accounting/intake/documents/${id}/file`, { headers: auth.token ? { Authorization: `Bearer ${auth.token}` } : {} });
  if (!res.ok) {
    let message = `The file couldn't be fetched (${res.status}).`;
    try { message = (await res.json()).error || message; } catch { /* not JSON */ }
    throw Object.assign(new Error(message), { status: res.status });
  }
  return res.blob();
}

export const selectCls = 'h-10 w-full rounded-xl border border-[#1D1D1F]/[0.10] bg-white/75 px-3 text-sm font-medium text-[#1D1D1F] outline-none focus:border-[#0A84FF] focus:ring-[3px] focus:ring-[#0A84FF]/25 disabled:text-[#86868B]';

export const sizeText = bytes => (bytes == null ? '' : bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`);
export const dayText = value => {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
};
