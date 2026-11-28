// Compliance › Tax codes: the book's tax codes (GST 0/5/12/18/28, exempt, nil, non-GST; the TDS natures; TCS), each pointing at the
// rule it follows and at the ledgers that carry its tax roles, and the HSN/SAC master with each code's GST rate history from the
// rules (master design row B3). The HSN/SAC master knows GSTN's official list (design 2026-11-21 §D): the panel's head is the file in use
// and a new file's review (HsnDirectoryHead.jsx), the code field shows GSTN's text as you type (HsnLookup.jsx), and a code's drawer shows
// its official text and headings.
//
//   GET  /general-accounting/tax-codes?book · POST /general-accounting/tax-codes · PUT /general-accounting/tax-codes/:id
//   POST /general-accounting/books/:bookId/tax-codes/seed          the default codes the book does not have yet
//   GET  /general-accounting/hsn-codes?book · POST /general-accounting/hsn-codes · PUT /general-accounting/hsn-codes/:id
//
// A code carries a rate as a label for a voucher form; the rate a calculation uses is always the active rule's. A code not in GSTN's
// list is a warning under the field, never a refusal.
import { useMemo, useState } from 'react';
import { api } from '../../../api.js';
import { Button, Checkbox, DataTable, Field, Input, Select, SubTabs, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import useReport from '../useReport.js';
import useFormWrite from '../useFormWrite.js';
import { LoadNotice } from '../ReportParts.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaHsnKind, gaHsnKindLabel, gaHsnPickedText } from '../../../lib/general-accounting/hsn.js';
import { ConfidenceBadge, Note, useCompliance } from './parts.jsx';
import HsnLookup, { HsnOfficial } from './HsnLookup.jsx';
import HsnDirectoryHead from './HsnDirectoryHead.jsx';
import Drawer from '../shell/Drawer.jsx';
import KeyBar from '../shell/KeyBar.jsx';

const ROLES_OF = {
  gst: ['output_cgst', 'output_sgst', 'output_igst', 'output_cess', 'input_cgst', 'input_sgst', 'input_igst', 'input_cess', 'rcm_payable'],
  tds: ['tds_payable', 'tds_receivable'], tcs: ['tcs_payable', 'tcs_receivable'],
};
const ROLE_LABEL = role => role.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase()).replace('Rcm', 'RCM').replace('Tds', 'TDS').replace('Tcs', 'TCS');
const SUPPLY = [['', '—'], ['b2b', 'B2B'], ['b2c', 'B2C'], ['export', 'Export'], ['sez', 'SEZ'], ['nil', 'Nil-rated'], ['exempt', 'Exempt'], ['non_gst', 'Non-GST'], ['import', 'Import'], ['rcm', 'Reverse charge']];

function CodeModal({ code, ledgers, onClose, onDone }) {
  const { book } = useCompliance();
  const toast = useToast();
  const { problems, attempt } = useFormWrite();
  const [f, setF] = useState(() => ({
    code: code?.code ?? '', kind: code?.kind ?? 'gst', label: code?.label ?? '', rule_key: code?.rule_key ?? '', rate: code?.rate ?? '',
    supply_type: code?.supply_type ?? '', section_code: code?.section_code ?? '', notes: code?.notes ?? '', active: code?.active ?? true,
    default_ledgers: { ...(code?.default_ledgers ?? {}) },
  }));
  const set = k => e => setF(prev => ({ ...prev, [k]: e.target.value }));
  const save = async () => {
    const body = { ...f, rate: f.rate === '' ? null : f.rate, rule_key: f.rule_key || null, supply_type: f.supply_type || null, section_code: f.section_code || null };
    let answer = null;
    const write = code ? async () => { answer = await api.put(`/general-accounting/tax-codes/${code.id}`, body); }
      : async () => { answer = await api.post('/general-accounting/tax-codes', { ...body, book_id: book.id }); };
    if (await attempt(write)) { (answer?.warnings || []).forEach(w => toast?.info(w)); toast?.success('Saved'); onDone(); onClose(); }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Accept', run: save, inInputs: true }], { scope: 'Tax code' });
  return (
    <Modal open wide onClose={onClose} title={code ? `Alter tax code ${code.code}` : 'Create a tax code'}
      footer={<><Button variant="secondary" onClick={onClose}>Quit (Esc)</Button><Button onClick={save}>Accept (Ctrl+A)</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Code" required hint={problems.code}><Input autoFocus={!code} value={f.code} onChange={set('code')} disabled={Boolean(code)} className="uppercase" /></Field>
        <Field label="Kind"><Select value={f.kind} onChange={set('kind')} options={[{ value: 'gst', label: 'GST' }, { value: 'tds', label: 'TDS' }, { value: 'tcs', label: 'TCS' }]} /></Field>
        <Field label="Label" required className="sm:col-span-2" hint={problems.label}><Input autoFocus={Boolean(code)} value={f.label} onChange={set('label')} /></Field>
        <Field label="Rule it follows" hint={problems.rule_key || 'A rule key, like IN.TDS.393.CONTRACT'}><Input value={f.rule_key} onChange={set('rule_key')} className="font-mono" /></Field>
        <Field label="Rate shown (%)" hint={problems.rate || 'A label; calculations use the active rule'}><Input inputMode="decimal" value={f.rate} onChange={set('rate')} /></Field>
        <Field label="Supply type"><Select value={f.supply_type} onChange={set('supply_type')} options={SUPPLY.map(([value, label]) => ({ value, label }))} /></Field>
        <Field label="Section" hint={problems.section_code}><Input value={f.section_code} onChange={set('section_code')} /></Field>
        {ROLES_OF[f.kind].map(role => (
          <Field key={role} label={`Ledger · ${ROLE_LABEL(role)}`}>
            <Select value={f.default_ledgers[role] ?? ''} onChange={e => setF(prev => ({ ...prev, default_ledgers: { ...prev.default_ledgers, [role]: e.target.value ? Number(e.target.value) : undefined } }))}
              options={[{ value: '', label: '—' }, ...ledgers.filter(l => l.tax_role === role || !l.tax_role).map(l => ({ value: l.id, label: l.name }))]} />
          </Field>
        ))}
        <Field label="Notes" className="sm:col-span-2"><Textarea value={f.notes} onChange={set('notes')} /></Field>
        <Checkbox label="Active" checked={f.active} onChange={e => setF(prev => ({ ...prev, active: e.target.checked }))} />
      </div>
      {problems.default_ledgers && <p className="mt-2 text-sm text-red-600">{problems.default_ledgers}</p>}
      {problems.form && <p className="mt-2 text-sm font-medium text-red-600">{problems.form}</p>}
    </Modal>
  );
}

function HsnModal({ hsn, onClose, onDone }) {
  const { book, can } = useCompliance();
  const toast = useToast();
  const { problems, attempt } = useFormWrite();
  // `official` is the text of GSTN's that "What it covers" was last filled with: the dialog's own, never sent.
  const [f, setF] = useState(() => ({ code: hsn?.code ?? '', description: hsn?.description ?? '', gst_rule_key: hsn?.gst_rule_key ?? '', uqc: hsn?.uqc ?? '', notes: hsn?.notes ?? '', active: hsn?.active ?? true, official: null }));
  const set = k => e => setF(prev => ({ ...prev, [k]: e.target.value }));
  // A code picked from GSTN's list, or typed and found there: the code, and its text in "What it covers" while that is empty or still the
  // official text it was last filled with (what a person wrote stays). Goods or services follows the code.
  const pick = entry => setF(prev => ({ ...prev, code: entry.code, description: gaHsnPickedText(prev.description, prev.official, entry.description), official: entry.description }));
  const save = async () => {
    const { official, ...form } = f;
    const body = { ...form, gst_rule_key: form.gst_rule_key || null, uqc: form.uqc || null };
    const write = hsn ? () => api.put(`/general-accounting/hsn-codes/${hsn.id}`, body) : () => api.post('/general-accounting/hsn-codes', { ...body, book_id: book.id });
    if (await attempt(write)) { toast?.success('Saved'); onDone(); onClose(); }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Accept', run: save, inInputs: true }], { scope: 'HSN/SAC' });
  const kind = gaHsnKindLabel(gaHsnKind(f.code));
  return (
    <Modal open size="lg" onClose={onClose} title={hsn ? `Alter ${hsn.code}` : 'Add an HSN or SAC code'}
      footer={<><Button variant="secondary" onClick={onClose}>Quit (Esc)</Button><Button onClick={save}>Accept (Ctrl+A)</Button></>}>
      <div className="space-y-3">
        <HsnLookup bookId={book.id} value={f.code} onChange={code => setF(prev => ({ ...prev, code }))} onPick={pick} required autoFocus={!hsn} disabled={Boolean(hsn)}
          canCheck={can('compliance')} hint={problems.code || kind || 'Goods: HSN, chapters 01 to 98. Services: SAC, chapter 99. Type a code, or words to find one.'} />
        <Field label="What it covers" required hint={problems.description}><Input autoFocus={Boolean(hsn)} value={f.description} onChange={set('description')} /></Field>
        <Field label="GST rate rule" hint={problems.gst_rule_key || 'Like IN.GST.RATE.4819; rules whose HSN prefixes cover the code apply too'}><Input value={f.gst_rule_key} onChange={set('gst_rule_key')} className="font-mono" /></Field>
        <Field label="Unit (UQC)" hint={problems.uqc || 'NOS, KGS, …'}><Input value={f.uqc} onChange={set('uqc')} className="uppercase" /></Field>
        <Field label="Notes"><Textarea value={f.notes} onChange={set('notes')} /></Field>
        <Checkbox label="Active" checked={f.active} onChange={e => setF(prev => ({ ...prev, active: e.target.checked }))} />
        {problems.form && <p className="text-sm font-medium text-red-600">{problems.form}</p>}
      </div>
    </Modal>
  );
}

// The HSN/SAC list with each code's rate history: used here and in the statutory drawer.
export function HsnPanel() {
  const { book, can, version, bump } = useCompliance();
  const { data, failed, reload } = useReport(`/general-accounting/hsn-codes?book=${book.id}`, version);
  const [open, setOpen] = useState(null);
  const [edit, setEdit] = useState(null);
  const codes = data?.codes ?? [];
  const openCode = codes.find(c => c.id === open) ?? null;
  const hot = [{ key: 'Alt+C', label: 'Add a code', run: () => setEdit({}), when: () => can('compliance'), bar: true }];
  useGaHotkeys(hot, { scope: 'HSN/SAC' });
  const columns = [
    { key: 'code', label: 'Code', card: 'title', render: r => <span className="font-mono font-semibold">{r.code}</span> },
    { key: 'kind', label: 'Kind', card: 'metric', render: r => (r.kind === 'services' ? 'Services (SAC)' : 'Goods (HSN)') },
    { key: 'description', label: 'What it covers', card: 'subtitle' },
    { key: 'uqc', label: 'Unit', render: r => r.uqc || '—' },
    { key: 'rate_today', label: 'GST today', align: 'right', card: 'metric', render: r => (r.rate_today == null ? <span className="text-amber-700">No active rule</span> : `${r.rate_today}%`) },
    { key: 'gst_rule_key', label: 'Rule', render: r => <span className="font-mono text-xs">{r.rule_today ? `${r.rule_today.rule_key} v${r.rule_today.version}` : r.gst_rule_key || '—'}</span> },
    { key: 'active', label: 'Active', render: r => (r.active ? 'Yes' : 'No') },
  ];
  return (
    <div className="space-y-3">
      <HsnDirectoryHead bookId={book.id} canChange={can('compliance')} version={version} />
      <div className="flex justify-end">{can('compliance') && <Button size="sm" onClick={() => setEdit({})}>Add a code (Alt+C)</Button>}</div>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the HSN/SAC codes" onRetry={reload} />
      <DataTable columns={columns} rows={codes} onRowClick={r => setOpen(r.id)} empty={data ? 'No codes yet.' : 'Loading…'}
        exportName={book.can_export ? `HSN-SAC — ${book.name}` : undefined} />
      <KeyBar bindings={hot} sticky={false} />
      {openCode && (
        <Drawer open onClose={() => setOpen(null)} width="lg" title={`${openCode.code} · ${openCode.description}`}
          subtitle="GSTN's text and headings for the code, and the GST rate history from every version of the rules that cover it"
          footer={can('compliance') ? <Button size="sm" variant="secondary" onClick={() => setEdit(openCode)}>Alter</Button> : null}>
          <div className="space-y-2">
            <HsnOfficial bookId={book.id} code={openCode.code} />
            {openCode.history.length === 0 && <Note tone="warn">No GST rate rule covers this code. Propose one in Rules.</Note>}
            {openCode.history.map(h => (
              <div key={h.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#1D1D1F]/[0.07] bg-white/70 px-3 py-2 text-sm">
                <span><b className="tabular-nums">{h.rate == null ? '—' : `${h.rate}%`}</b> · <span className="font-mono text-xs">{h.rule_key} v{h.version}</span></span>
                <span className="text-xs tabular-nums text-slate-500">{h.effective_from} → {h.effective_to || 'open'} · {h.status}</span>
                <ConfidenceBadge confidence={h.confidence} />
              </div>
            ))}
          </div>
        </Drawer>
      )}
      {edit && <HsnModal hsn={edit.id ? edit : null} onClose={() => setEdit(null)} onDone={bump} />}
    </div>
  );
}

function CodesPanel() {
  const { book, can, version, bump } = useCompliance();
  const toast = useToast();
  const { data, failed, reload } = useReport(`/general-accounting/tax-codes?book=${book.id}`, version);
  const [edit, setEdit] = useState(null);
  const codes = useMemo(() => data?.codes ?? [], [data]);
  const seed = async () => {
    try { const r = await api.post(`/general-accounting/books/${book.id}/tax-codes/seed`, {}); toast?.success(`${r.created.length} codes added`); bump(); } catch { /* said */ }
  };
  const hot = [{ key: 'Alt+C', label: 'Create a code', run: () => setEdit({}), when: () => can('compliance'), bar: true }];
  useGaHotkeys(hot, { scope: 'Tax codes' });
  const columns = [
    { key: 'code', label: 'Code', card: 'title', render: r => <span className="font-semibold">{r.code}</span> },
    { key: 'kind', label: 'Kind', card: 'metric', render: r => r.kind.toUpperCase() },
    { key: 'label', label: 'Label', card: 'subtitle' },
    { key: 'rate', label: 'Rate', align: 'right', render: r => (r.rate == null ? '—' : `${r.rate}%`) },
    { key: 'rule_key', label: 'Rule', render: r => (r.rule_key ? <span className={`font-mono text-xs ${r.rule_known ? '' : 'text-amber-700'}`}>{r.rule_key}{r.rule_known ? '' : ' (not in the book yet)'}</span> : '—') },
    { key: 'ledgers', label: 'Ledgers', sortable: false, export: r => r.ledgers.map(l => `${l.role}: ${l.name ?? l.ledger_id}`).join('; '),
      render: r => (r.ledgers.length ? <span className="text-xs">{r.ledgers.map(l => l.name ?? `#${l.ledger_id}`).join(', ')}</span> : <span className="text-xs text-slate-400">None yet</span>) },
    { key: 'active', label: 'Active', render: r => (r.active ? 'Yes' : 'No') },
  ];
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap justify-end gap-2">
        {can('compliance') && codes.length === 0 && <Button size="sm" variant="secondary" onClick={seed}>Add the default codes</Button>}
        {can('compliance') && <Button size="sm" onClick={() => setEdit({})}>Create a code (Alt+C)</Button>}
      </div>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the tax codes" onRetry={reload} />
      <DataTable columns={columns} rows={codes} onRowClick={r => can('compliance') && setEdit(r)} empty={data ? 'No tax codes yet: add the default codes.' : 'Loading…'}
        exportName={book.can_export ? `Tax codes — ${book.name}` : undefined} />
      <KeyBar bindings={hot} sticky={false} />
      {edit && <CodeModal code={edit.id ? edit : null} ledgers={data?.tax_ledgers ?? []} onClose={() => setEdit(null)} onDone={bump} />}
    </div>
  );
}

export default function TaxCodesTab() {
  const [view, setView] = useState('codes');
  return (
    <div className="space-y-4">
      <SubTabs views={[{ key: 'codes', label: 'Tax codes' }, { key: 'hsn', label: 'HSN/SAC and GST rates' }]} active={view} onChange={setView} />
      {view === 'codes' ? <CodesPanel /> : <HsnPanel />}
    </div>
  );
}
