// Compliance — the statutory masters and details (master design §8 item 3): a type-to-filter list (Ctrl+Alt+S on the Compliance
// page, and the shell's Create/Alter list through ?open=<id>) in two sections,
//   Statutory masters  GST registration · HSN/SAC and GST rates · TDS nature of payment · TCS nature of goods
//   Statutory details  Company GST details · Company TDS details · Company TCS details · PAN details
// each opening as a modal (the short forms of the tax profile) or a right drawer (the lists: HSN/SAC with its rate history, the TDS
// and TCS natures with their rules). Typing filters; Up and Down move; Enter opens; Esc closes.
//
// The four profile forms all save the one tax profile (PUT /general-accounting/books/:bookId/tax-profile): each sends the whole
// profile with its own part changed, so saving one part never clears another.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../../../api.js';
import { Button, DataTable, Field, Input, Select, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import useReport from '../useReport.js';
import useFormWrite from '../useFormWrite.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { GA_AATO_BANDS, GA_EINVOICE, GA_FILING, GA_YES_NO } from '../../../lib/general-accounting/compliance.js';
import { HsnPanel } from './TaxCodesTab.jsx';
import { ConfidenceBadge, Note, useCompliance } from './parts.jsx';
import Drawer from '../shell/Drawer.jsx';

export const STATUTORY_ITEMS = Object.freeze([
  { id: 'gst-registration', section: 'Statutory masters', label: 'GST registration', hint: 'GSTIN, state, filing frequency, e-invoicing', kind: 'modal', part: 'gst' },
  { id: 'hsn-gst', section: 'Statutory masters', label: 'HSN/SAC and GST rates', hint: 'Codes with their rate history and sources', kind: 'drawer' },
  { id: 'tds-nature', section: 'Statutory masters', label: 'TDS nature of payment', hint: 'Sections, rates, thresholds', kind: 'drawer' },
  { id: 'tcs-nature', section: 'Statutory masters', label: 'TCS nature of goods', hint: 'Collection at source', kind: 'drawer' },
  { id: 'company-gst', section: 'Statutory details', label: 'Company GST details', hint: 'The book’s GSTIN and filing', kind: 'modal', part: 'gst' },
  { id: 'company-tds', section: 'Statutory details', label: 'Company TDS details', hint: 'TAN, deductor', kind: 'modal', part: 'tds' },
  { id: 'company-tcs', section: 'Statutory details', label: 'Company TCS details', hint: 'Collector', kind: 'modal', part: 'tcs' },
  { id: 'company-pan', section: 'Statutory details', label: 'PAN details', hint: 'PAN and legal name', kind: 'modal', part: 'pan' },
]);

const opts = map => Object.entries(map).map(([value, label]) => ({ value, label }));
const PROFILE_FIELDS = ['legal_name', 'gstin', 'pan', 'tan', 'state_code', 'gst_filing', 'einvoice', 'tds_deductor', 'tcs_collector', 'aato_band', 'notes'];
const PART_TITLES = { gst: 'GST registration', tds: 'Company TDS details', tcs: 'Company TCS details', pan: 'PAN details' };

// One part of the tax profile, as a modal. Ctrl+A saves, Esc leaves.
export function ProfileForm({ part, onClose, onSaved }) {
  const { book } = useCompliance();
  const toast = useToast();
  const { problems, attempt } = useFormWrite();
  const { data } = useReport(`/general-accounting/books/${book.id}/tax-profile`);
  const [f, setF] = useState(null);
  useEffect(() => {
    if (!data || f) return;
    const p = data.profile ?? {};
    setF(Object.fromEntries(PROFILE_FIELDS.map(k => [k, p[k] ?? (['gst_filing', 'einvoice', 'tds_deductor', 'tcs_collector'].includes(k) ? 'unknown' : '')])));
  }, [data, f]);
  const set = k => e => setF(prev => ({ ...prev, [k]: e.target.value }));
  const save = async () => {
    if (!f) return;
    const body = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v === '' ? null : v]));
    let answer = null;
    if (await attempt(async () => { answer = await api.put(`/general-accounting/books/${book.id}/tax-profile`, body); })) {
      (answer?.warnings || []).forEach(w => toast?.info(w));
      toast?.success('Saved');
      onSaved?.();
      onClose();
    }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Accept', run: save, inInputs: true }], { scope: PART_TITLES[part] });
  const def = data?.defaults ?? {};
  return (
    <Modal open onClose={onClose} title={PART_TITLES[part]}
      footer={<><Button variant="secondary" onClick={onClose}>Quit (Esc)</Button><Button onClick={save} disabled={!f}>Accept (Ctrl+A)</Button></>}>
      {!f && <p className="text-sm text-slate-400">Loading…</p>}
      {f && (
        <div className="space-y-3">
          {part === 'gst' && (
            <>
              <Field label="GSTIN" hint={problems.gstin || (def.gstin && !f.gstin ? `The billing entity's is ${def.gstin}: leave blank to use it` : 'The PAN and state are read from it')}>
                <Input autoFocus value={f.gstin} onChange={set('gstin')} className="font-mono uppercase" placeholder={def.gstin || ''} />
              </Field>
              <Field label="Legal name" hint={problems.legal_name}><Input value={f.legal_name} onChange={set('legal_name')} placeholder={def.legal_name || ''} /></Field>
              <Field label="State code" hint={problems.state_code || 'Two digits, as a GSTIN starts (03 is Punjab)'}><Input value={f.state_code} onChange={set('state_code')} placeholder={def.state_code || ''} /></Field>
              <Field label="GST filing" hint={problems.gst_filing}><Select value={f.gst_filing} onChange={set('gst_filing')} options={opts(GA_FILING)} /></Field>
              <Field label="e-Invoicing" hint={problems.einvoice}><Select value={f.einvoice} onChange={set('einvoice')} options={opts(GA_EINVOICE)} /></Field>
              <Field label="Aggregate turnover band (the highest of any year since 2017-18)" hint={problems.aato_band}>
                <Select value={f.aato_band} onChange={set('aato_band')} options={[{ value: '', label: 'To confirm' }, ...opts(GA_AATO_BANDS)]} />
              </Field>
            </>
          )}
          {part === 'tds' && (
            <>
              <Field label="Does this book deduct TDS?" hint={problems.tds_deductor || 'For an individual\'s business it depends on the previous year\'s turnover: confirm with the CA (rule IN.TDS.APPLICABILITY).'}>
                <Select value={f.tds_deductor} onChange={set('tds_deductor')} options={opts(GA_YES_NO)} />
              </Field>
              <Field label="TAN" hint={problems.tan || 'Four letters, five digits and a letter'}><Input autoFocus value={f.tan} onChange={set('tan')} className="font-mono uppercase" /></Field>
            </>
          )}
          {part === 'tcs' && (
            <Field label="Does this book collect TCS?" hint={problems.tcs_collector || 'TCS on scrap sales is to confirm (rule IN.TCS.SCRAP).'}>
              <Select value={f.tcs_collector} onChange={set('tcs_collector')} options={opts(GA_YES_NO)} />
            </Field>
          )}
          {part === 'pan' && (
            <>
              <Field label="PAN" hint={problems.pan || (f.gstin ? 'Read from the GSTIN when left blank' : null)}><Input autoFocus value={f.pan} onChange={set('pan')} className="font-mono uppercase" placeholder={def.pan || ''} /></Field>
              <Field label="Legal name" hint={problems.legal_name}><Input value={f.legal_name} onChange={set('legal_name')} placeholder={def.legal_name || ''} /></Field>
            </>
          )}
          <Field label="Notes"><Textarea value={f.notes} onChange={set('notes')} /></Field>
          {problems.form && <p className="text-sm font-medium text-red-600">{problems.form}</p>}
        </div>
      )}
    </Modal>
  );
}

// The TDS or TCS natures: the codes of that kind and the rule each points at, with its rates and thresholds.
function NaturesDrawer({ kind, onClose }) {
  const { book, version } = useCompliance();
  const codes = useReport(`/general-accounting/tax-codes?book=${book.id}`, version);
  const rules = useReport(`/general-accounting/tax-rules?book=${book.id}`, version);
  const rows = useMemo(() => {
    const all = rules.data?.rules ?? [];
    const area = kind === 'tds' ? 'tds_rate' : 'tcs_rate';
    const fromCodes = (codes.data?.codes ?? []).filter(c => c.kind === kind).map(c => ({ key: `code-${c.id}`, code: c.code, label: c.label, rule_key: c.rule_key }));
    const keys = new Set(fromCodes.map(r => r.rule_key).filter(Boolean));
    const extra = [...new Set(all.filter(r => r.area === area && !keys.has(r.rule_key)).map(r => r.rule_key))].map(k => ({ key: `rule-${k}`, code: '—', label: all.find(r => r.rule_key === k).title, rule_key: k }));
    return [...fromCodes, ...extra].map(r => {
      const versions = all.filter(x => x.rule_key === r.rule_key);
      const rule = versions.find(x => x.in_force) ?? versions[0] ?? null;
      return { ...r, rule };
    });
  }, [codes.data, rules.data, kind]);
  const rate = (r, k) => { const v = r.rule?.params?.rates?.[k]; return v == null ? '—' : `${v}%`; };
  const columns = [
    { key: 'code', label: 'Code', card: 'title', render: r => <span className="font-semibold">{r.code}</span> },
    { key: 'label', label: 'Nature', card: 'subtitle' },
    { key: 'rule_key', label: 'Rule', render: r => <span className="font-mono text-xs">{r.rule_key || '—'}</span> },
    { key: 'status', label: 'Rule status', render: r => (r.rule ? <span className="text-xs">{r.rule.in_force ? 'Active, in force' : r.rule.status}</span> : <span className="text-xs text-slate-400">No rule</span>) },
    ...(kind === 'tds' ? [
      { key: 'ih', label: 'Individual/HUF', align: 'right', render: r => rate(r, 'individual_huf') },
      { key: 'co', label: 'Company / others', align: 'right', render: r => `${rate(r, 'company')} / ${rate(r, 'other')}` },
      { key: 'np', label: 'No PAN', align: 'right', render: r => rate(r, 'no_pan') },
      { key: 'th', label: 'Thresholds', render: r => {
        const p = r.rule?.params ?? {};
        const parts = [p.threshold_single != null && `₹${p.threshold_single.toLocaleString('en-IN')} a payment`, p.threshold_aggregate != null && `₹${p.threshold_aggregate.toLocaleString('en-IN')} a year`,
          p.threshold_monthly != null && `₹${p.threshold_monthly.toLocaleString('en-IN')} a month`].filter(Boolean);
        return <span className="text-xs">{parts.join(' · ') || '—'}</span>;
      } },
    ] : [{ key: 'rate', label: 'Rate', align: 'right', render: r => (r.rule?.params?.rate == null ? 'To confirm' : `${r.rule.params.rate}%`) }]),
    { key: 'confidence', label: 'Confidence', render: r => (r.rule ? <ConfidenceBadge confidence={r.rule.confidence} /> : null) },
  ];
  return (
    <Drawer open onClose={onClose} width="xl" title={kind === 'tds' ? 'TDS nature of payment' : 'TCS nature of goods'}
      subtitle="The codes of this kind and the rules behind them; rates come only from an active rule">
      <DataTable columns={columns} rows={rows} getRowId={r => r.key} empty="No natures yet: add the default tax codes and propose the sourced rules." dense />
      <Note className="mt-3" tone="quiet">Change a rate by proposing a new version of its rule in Compliance › Rules: a second person reviews it.</Note>
    </Drawer>
  );
}

// The type-to-filter list, in its two sections.
function Palette({ onClose, onOpen }) {
  const { can } = useCompliance();
  const [text, setText] = useState('');
  const [at, setAt] = useState(0);
  const items = STATUTORY_ITEMS.filter(i => !text.trim() || `${i.label} ${i.hint} ${i.section}`.toLowerCase().includes(text.trim().toLowerCase()));
  useEffect(() => { setAt(0); }, [text]);
  useGaHotkeys([
    { key: 'Down', label: 'Next', run: () => setAt(a => Math.min(items.length - 1, a + 1)), inInputs: true },
    { key: 'Up', label: 'Previous', run: () => setAt(a => Math.max(0, a - 1)), inInputs: true },
    { key: 'Enter', label: 'Open', run: () => items[at] && onOpen(items[at].id), inInputs: true },
  ], { scope: 'Statutory masters & details' });
  const sections = [...new Set(items.map(i => i.section))];
  return (
    <Modal open onClose={onClose} title="Statutory masters & details">
      <Input autoFocus value={text} onChange={e => setText(e.target.value)} placeholder="Type to filter…" />
      <div className="mt-3 space-y-3">
        {sections.map(section => (
          <div key={section}>
            <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">{section}</div>
            <ul>
              {items.filter(i => i.section === section).map(i => {
                const index = items.indexOf(i);
                const editable = i.kind === 'drawer' || can('compliance') || can('admin');
                return (
                  <li key={i.id}>
                    <button type="button" onMouseEnter={() => setAt(index)} onClick={() => onOpen(i.id)}
                      className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-sm ${index === at ? 'bg-[#0A84FF]/10 text-[#0064D2]' : 'hover:bg-[#1D1D1F]/[0.04]'}`}>
                      <span className="font-medium">{i.label}</span>
                      <span className="text-xs text-slate-500">{i.hint}{!editable ? ' · view only' : ''}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
        {!items.length && <p className="px-3 py-2 text-sm text-slate-400">Nothing matches.</p>}
      </div>
    </Modal>
  );
}

export default function Statutory({ paletteOpen, onClosePalette, open, onOpen, onClose, onSaved }) {
  const item = STATUTORY_ITEMS.find(i => i.id === open) ?? null;
  return (
    <>
      {paletteOpen && <Palette onClose={onClosePalette} onOpen={onOpen} />}
      {item?.kind === 'modal' && <ProfileForm part={item.part} onClose={onClose} onSaved={onSaved} />}
      {item?.id === 'hsn-gst' && (
        <Drawer open onClose={onClose} width="xl" title="HSN/SAC and GST rates" subtitle="Each code with the rate rules that cover it, every version and its source">
          <HsnPanel />
        </Drawer>
      )}
      {item?.id === 'tds-nature' && <NaturesDrawer kind="tds" onClose={onClose} />}
      {item?.id === 'tcs-nature' && <NaturesDrawer kind="tcs" onClose={onClose} />}
    </>
  );
}
