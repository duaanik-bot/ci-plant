// The reads behind a record's panel (RecordPanel.jsx, RecordDrawer.jsx): one GET for the comments, tasks and documents of a record,
// asked again when another login changes one of them (the realtime feed of ga_comments, ga_tasks, ga_documents, ga_links), and the
// file helpers a document needs.
//
//   const panel = useRecordPanel('voucher', 12);    // { data, failed, loading, reload }
//
// `data` is GET /general-accounting/records/:entity/:id's answer for THIS record, or null: an answer that came for another record is never
// handed back (the newest-answer gate), so a panel never shows one record's comments under another's name. A record the login may not
// see answers 404; `failed` is then 'gone', and anything else that failed is 'trouble' (with a Retry).
// Client code: no Object.hasOwn, no JSX (this is a .js file), storage only through lib/safeStorage.js (none is needed here).
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, auth } from '../../../api.js';
import useRealtimeRefresh from '../../../lib/useRealtimeRefresh.js';
import { newestAnswerGate } from '../../../lib/newestAnswer.js';
import { gaCollabId, gaIsRecordEntity } from '../../../lib/general-accounting/collab.js';

export const GA_PANEL_TABLES = Object.freeze(['ga_comments', 'ga_tasks', 'ga_documents', 'ga_links']);

export const gaRecordUrl = (entity, id) => (gaIsRecordEntity(entity) && gaCollabId(id) != null
  ? `/general-accounting/records/${entity}/${gaCollabId(id)}` : null);

export default function useRecordPanel(entity, entityId, { enabled = true } = {}) {
  const url = enabled ? gaRecordUrl(entity, entityId) : null;
  const [answer, setAnswer] = useState({ url: null, data: null });
  const [failed, setFailed] = useState(null);
  const gate = useRef(null);
  if (!gate.current) gate.current = newestAnswerGate();

  const load = useCallback(async () => {
    if (!url) return;
    const seq = gate.current.begin();
    try {
      const data = await api.get(url);
      if (!gate.current.accept(seq)) return;
      setAnswer({ url, data });
      setFailed(null);
    } catch (e) {
      setFailed(e?.status === 404 ? 'gone' : 'trouble');
    }
  }, [url]);

  useEffect(() => { setFailed(null); load(); }, [load]);
  useRealtimeRefresh(load, GA_PANEL_TABLES, { enabled: Boolean(url) });

  const data = answer.url === url ? answer.data : null;
  return { data, failed, loading: Boolean(url) && !data && !failed, reload: load };
}

// ── Files ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

// A chosen file as base64 text, without the data: prefix: the way POST /general-accounting/documents takes it.
export function gaFileBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result ?? '');
      const at = text.indexOf(',');
      resolve(at >= 0 ? text.slice(at + 1) : text);
    };
    reader.onerror = () => reject(reader.error || new Error("The file couldn't be read."));
    reader.readAsDataURL(file);
  });
}

// A document's file as a Blob, with the login's token (the ERP's other file links do the same: Chat, the COA register). A download is
// asked as one (?download=1), and the server logs it; a look in the page is not logged.
export async function gaDocumentBlob(id, { download = false } = {}) {
  const res = await fetch(`/api/general-accounting/documents/${id}/content${download ? '?download=1' : ''}`, {
    headers: auth.token ? { Authorization: `Bearer ${auth.token}` } : {},
  });
  if (!res.ok) {
    let message = `The file couldn't be fetched (${res.status}).`;
    try { message = (await res.json()).error || message; } catch { /* not JSON: keep the plain sentence */ }
    throw Object.assign(new Error(message), { status: res.status });
  }
  return res.blob();
}

// Hand a Blob to the browser as a download under `name`.
export function gaSaveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name || 'document';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
