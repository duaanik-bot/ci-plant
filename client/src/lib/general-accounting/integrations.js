// General Accounting — Integrations and automation, the pure half of the screens (design 2026-11-20 §8.4): the words and tones the
// Integrations page uses for a document's state, a run's outcome and a link's status, the five tabs, what each rule mode does, a rule's
// one-line summary, and the mapping helpers the rule editor needs (what is still missing, the mapping a save sends). PURE ESM, no React,
// no DOM, no imports: the server tests import it by relative path and the browser bundles it as written. No Object.hasOwn (the ERP's
// browser baseline): Object.prototype.hasOwnProperty.call.

const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);

// The page's tabs, in order, with the key each is bound to (Alt+1…Alt+5).
export const GA_INT_TABS = Object.freeze([
  Object.freeze({ key: 'sources', label: 'Sources' }),
  Object.freeze({ key: 'rules', label: 'Rules' }),
  Object.freeze({ key: 'preview', label: 'Preview & run' }),
  Object.freeze({ key: 'exceptions', label: 'Exceptions' }),
  Object.freeze({ key: 'history', label: 'History' }),
]);
const TAB_KEYS = GA_INT_TABS.map(t => t.key);

// The tab a path or query names: integrations/<tab> (the shell routes integrations/*), else ?tab=, else Sources.
export function gaIntTabOf(pathRest, queryTab) {
  const first = String(pathRest ?? '').split('/')[0];
  if (TAB_KEYS.includes(first)) return first;
  return TAB_KEYS.includes(queryTab) ? queryTab : 'sources';
}

// The tables an Integrations screen listens to for live refresh (useRealtimeRefresh): the Foundation's three and this slice's two,
// with the vouchers a run makes and the links it settles.
export const GA_INT_TABLES = Object.freeze([
  'ga_posting_rules', 'ga_source_links', 'ga_integration_runs', 'ga_posting_rule_versions', 'ga_integration_run_items', 'ga_vouchers',
]);

// What a document is to the books (a preview's states).
export const GA_INT_STATE = Object.freeze({
  new: Object.freeze({ label: 'New', tone: 'blue', says: 'Not in the books yet: a run makes its voucher' }),
  in_books: Object.freeze({ label: 'In the books', tone: 'green', says: 'Posted, and the document still says what was posted' }),
  waiting: Object.freeze({ label: 'Waiting', tone: 'amber', says: 'A draft, or waiting for an Approver' }),
  changed: Object.freeze({ label: 'Changed since posting', tone: 'red', says: 'The ERP document changed after it was posted' }),
  deleted: Object.freeze({ label: 'Deleted at the ERP', tone: 'red', says: 'The ERP document was deleted or cancelled after it was posted' }),
  problem: Object.freeze({ label: 'Problem', tone: 'red', says: 'It cannot be posted as it stands' }),
  skipped: Object.freeze({ label: 'Skipped', tone: 'slate', says: 'Not to be posted' }),
});

// What a run did to a document.
export const GA_INT_OUTCOME = Object.freeze({
  drafted: Object.freeze({ label: 'Drafted', tone: 'amber' }),
  submitted: Object.freeze({ label: 'Waiting for approval', tone: 'amber' }),
  posted: Object.freeze({ label: 'Posted', tone: 'green' }),
  existing: Object.freeze({ label: 'Already in the books', tone: 'slate' }),
  failed: Object.freeze({ label: 'Failed', tone: 'red' }),
  changed: Object.freeze({ label: 'Changed since posting', tone: 'red' }),
  deleted: Object.freeze({ label: 'Deleted at the ERP', tone: 'red' }),
  skipped: Object.freeze({ label: 'Skipped', tone: 'slate' }),
  pending: Object.freeze({ label: 'Waiting for you', tone: 'blue' }),
});

// A source link's status, as the document register says it.
export const GA_INT_LINK = Object.freeze({
  pending: Object.freeze({ label: 'Waiting for you', tone: 'blue' }),
  drafted: Object.freeze({ label: 'Drafted', tone: 'amber' }),
  posted: Object.freeze({ label: 'Posted', tone: 'green' }),
  skipped: Object.freeze({ label: 'Not posted', tone: 'slate' }),
  changed: Object.freeze({ label: 'Changed since posting', tone: 'red' }),
  deleted: Object.freeze({ label: 'Deleted at the ERP', tone: 'red' }),
  failed: Object.freeze({ label: 'Failed', tone: 'red' }),
});

// The chip classes of a tone (CI ERP's own tints).
export const GA_INT_TONE = Object.freeze({
  blue: 'bg-[#E1EFFF] text-[#0064D2]', green: 'bg-emerald-50 text-emerald-700', amber: 'bg-amber-50 text-amber-700',
  red: 'bg-red-50 text-red-700', slate: 'bg-[#1D1D1F]/[0.05] text-[#6E6E73]',
});
export const gaIntChip = (map, key) => (has(map, key) ? map[key] : { label: String(key ?? '—').replace(/_/g, ' '), tone: 'slate' });

// The four modes of a rule, in the words the editor uses.
export const GA_INT_MODES = Object.freeze([
  Object.freeze({ key: 'review', label: 'Review', says: 'Nothing is made by itself. A run lists the new documents; you pick the ones to draft.' }),
  Object.freeze({ key: 'draft', label: 'Draft', says: 'A run makes drafts. A person checks each and submits it from the Day Book.' }),
  Object.freeze({ key: 'submit', label: 'Submit', says: "A run makes and submits each voucher. The book's approval rules decide whether it posts or waits." }),
  Object.freeze({ key: 'post', label: 'Post', says: 'A run posts each voucher up to the auto limit (Admins only). Above it, or in a closing month, it waits for an Approver.' }),
]);
export const gaIntModeOf = key => GA_INT_MODES.find(m => m.key === key) ?? GA_INT_MODES[0];

// A rule's one line for the Sources table: "Not set up", "Off · v2", "On · Submit · v3".
export function gaIntRuleSummary(rule) {
  if (!rule || rule.id == null) return 'Not set up';
  const mode = gaIntModeOf(rule.mode).label;
  return rule.enabled ? `On · ${mode} · v${rule.version}` : `Off · v${rule.version}`;
}

// The fields of a source that must be filled before it can be switched on, and are not. `fields` are the source's descriptors (the
// server's), `mapping` the rule's mapping as edited. A field marked 'when_used' is asked for by a document that needs it, not here.
export function gaIntMissing(fields, mapping) {
  return (fields ?? []).filter(f => f.required === true && !gaIntFieldSet(f, mapping?.[f.key])).map(f => f.label);
}
export function gaIntFieldSet(field, value) {
  if (field.kind === 'ledger' || field.kind === 'rate_per_1000') return Number.isInteger(value) && value > 0;
  if (field.kind === 'bool') return value === true || value === false;
  if (field.kind === 'choice') return typeof value === 'string' && value !== '';
  if (field.kind === 'ledger_map') return value != null && typeof value === 'object' && Object.keys(value).length > 0;
  return value != null;
}

// The mapping a save sends: only the source's own fields, empty ones left out, ledger ids and rates as numbers, maps without blanks.
export function gaIntMappingToSave(fields, mapping) {
  const out = {};
  for (const f of fields ?? []) {
    const v = mapping?.[f.key];
    if (v == null || v === '') continue;
    if (f.kind === 'ledger' || f.kind === 'rate_per_1000') {
      const n = Number(v);
      if (Number.isInteger(n) && n > 0) out[f.key] = n;
    } else if (f.kind === 'bool') {
      out[f.key] = v === true;
    } else if (f.kind === 'choice') {
      out[f.key] = String(v);
    } else if (f.kind === 'ledger_map' && typeof v === 'object') {
      const map = {};
      for (const [key, id] of Object.entries(v)) {
        const n = Number(id);
        if (id !== '' && id != null && Number.isInteger(n) && n > 0) map[key] = n;
      }
      if (Object.keys(map).length) out[f.key] = map;
    }
  }
  return out;
}

// The keys a ledger map asks for: its own list, or (HR pay channels) the channels the server sent.
export function gaIntMapKeys(field, payChannels) {
  if (Array.isArray(field.keys)) return field.keys.map(k => ({ key: k, label: k.toUpperCase() === k ? k : k.charAt(0).toUpperCase() + k.slice(1) }));
  if (field.keys_from === 'pay_channels') return (payChannels ?? []).map(c => ({ key: c.code, label: c.label ? `${c.label} (${c.code})` : c.code }));
  return [];
}

// A rate per 1,000 pieces typed in rupees ("850" or "850.50") as whole paise, or null for nothing; anything else is NaN (the editor
// says so). And back, for the box.
export function gaIntRateTyped(text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  const m = /^([0-9]{1,9})(?:\.([0-9]{1,2}))?$/.exec(t);
  return m ? Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0')) : NaN;
}
export const gaIntRateText = paise => (Number.isInteger(paise) && paise > 0 ? `${Math.floor(paise / 100)}.${String(paise % 100).padStart(2, '0')}` : '');

// An amount typed in rupees as whole paise, null for nothing, NaN for what is not an amount (the auto limit box).
export function gaIntRupeesTyped(text) {
  const t = String(text ?? '').trim().replace(/,/g, '');
  if (!t) return null;
  const m = /^([0-9]{1,12})(?:\.([0-9]{1,2}))?$/.exec(t);
  return m ? Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0')) : NaN;
}

// The sentence a run's counts make: "3 posted · 1 waiting for approval · 2 already in the books". Zero counts are left out.
export function gaIntCountsText(counts, map = GA_INT_OUTCOME) {
  const parts = Object.entries(counts ?? {}).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${gaIntChip(map, k).label.toLowerCase()}`);
  return parts.length ? parts.join(' · ') : 'Nothing to do';
}

// Which ERP screens are inside the app (a path) — every source's `doc_url` is one; an outside address never is.
export const gaIntIsAppPath = url => typeof url === 'string' && url.startsWith('/') && !url.startsWith('//');
