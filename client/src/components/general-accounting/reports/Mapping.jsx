// Mapping: the Reports page's statement mapping (MASTER §4 B11): how the book's groups and ledgers fall into the lines of the ICAI format for
// non-corporate entities and of Schedule III. Props: { book, can, query, change, drillTo, version, onChanged }
//
// GET /general-accounting/reports/mapping?book&template; PUT it (the accountant: capability `ledger`) with the overrides; POST …/confirm (an
// Approver) with a note of who it was reviewed with. Every group and ledger shows its line and why (the default for its group, a choice
// made for it or a group above it, the stock change, or the fallback for its nature, flagged). A change is a new version, unconfirmed
// until someone confirms it again. Both formats are templates to confirm with a professional (design §14).
import { useEffect, useMemo, useState } from 'react';
import useReport from '../useReport.js';
import { Button, Field, Input, Select, SearchInput, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import { api } from '../../../api.js';
import ReportFrame from './ReportFrame.jsx';

export default function Mapping({ book, can, query, change, drillTo, version, onChanged }) {
  const toast = useToast();
  const template = query.get('template') === 'schedule3' ? 'schedule3' : 'icai_noncorp';
  const { data, failed, reload } = useReport(`/general-accounting/reports/mapping?book=${book.id}&template=${template}`, version);
  const [edits, setEdits] = useState({ groups: {}, ledgers: {} });
  const [search, setSearch] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (data) setEdits({ groups: { ...data.overrides.groups }, ledgers: { ...data.overrides.ledgers } }); }, [data]);
  const mayEdit = can('ledger');
  const mayConfirm = can('approve');
  const lines = useMemo(() => (data ? { bs: data.template.bs, pl: data.template.pl } : { bs: [], pl: [] }), [data]);
  const changed = data && JSON.stringify(edits) !== JSON.stringify({ groups: data.overrides.groups, ledgers: data.overrides.ledgers });
  const pick = (part, id, value) => setEdits(e => {
    const next = { ...e[part] };
    if (value) next[String(id)] = value; else delete next[String(id)];
    return { ...e, [part]: next };
  });
  const save = async () => {
    setBusy(true);
    try { await api.put('/general-accounting/reports/mapping', { book_id: book.id, template, overrides: edits }); toast?.success('Mapping saved: it needs confirming again.'); await reload(); onChanged?.(); }
    catch { /* said */ } finally { setBusy(false); }
  };
  const confirm = async () => {
    setBusy(true);
    try { await api.post('/general-accounting/reports/mapping/confirm', { book_id: book.id, template, note: note || null }); setConfirming(false); await reload(); onChanged?.(); }
    catch { /* said */ } finally { setBusy(false); }
  };
  const words = search.trim().toLowerCase();
  const lineSelect = (row, part) => (
    <Select disabled={!mayEdit} value={edits[part][String(row.id)] ?? ''} onChange={e => pick(part, row.id, e.target.value)} className="h-8 text-xs">
      <option value="">{`Default — ${(lines[row.statement].find(l => l.key === row.line) ?? {}).label ?? row.line}`}</option>
      {lines[row.statement].map(l => <option key={l.key} value={l.key}>{l.label}</option>)}
    </Select>
  );

  return (
    <ReportFrame book={book} tab="mapping" title="Statement mapping" periodText={data ? `${data.template.label} · version ${data.version || 1}` : ''} drillTo={drillTo}
      loading={!data} failed={failed} onRetry={reload} notes={data ? [data.note] : []}
      toolbar={<>
        <Field label="Format" className="w-56">
          <Select value={template} onChange={e => change({ template: e.target.value === 'icai_noncorp' ? null : e.target.value })}>
            <option value="icai_noncorp">ICAI non-corporate (proprietorships)</option>
            <option value="schedule3">Schedule III (companies)</option>
          </Select>
        </Field>
        <SearchInput value={search} onChange={setSearch} placeholder="Find a group or ledger…" className="w-64" />
        {mayEdit && <Button size="sm" disabled={!changed || busy} onClick={save}>Save mapping</Button>}
        {mayConfirm && data?.status !== 'confirmed' && <Button size="sm" variant="secondary" disabled={busy || changed} onClick={() => setConfirming(true)}>Confirm…</Button>}
      </>}
      banner={data && (
        <div className={`mb-3 rounded-xl border px-3 py-2 text-xs ${data.status === 'confirmed' ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-amber-200 bg-amber-50 text-amber-900'}`}>
          {data.status === 'confirmed'
            ? `Confirmed by ${data.confirmed_by}${data.confirm_note ? ` — ${data.confirm_note}` : ''}.`
            : 'Not confirmed — needs professional confirmation before the statements in this format are relied on.'}
          {(data.unmapped.groups + data.unmapped.ledgers) > 0 && ` ${data.unmapped.ledgers} ledger(s) and ${data.unmapped.groups} group(s) fall to the fallback line.`}
        </div>
      )}>
      {data && (
        <div className="grid gap-4 xl:grid-cols-2">
          <section className="ci-data-panel overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <caption className="px-3 pt-3 text-left text-xs font-bold uppercase tracking-[0.08em] text-[#6E6E73]">Groups</caption>
              <tbody>
                {data.groups.filter(g => !words || g.name.toLowerCase().includes(words)).map(g => (
                  <tr key={g.id} className="border-t border-[#1D1D1F]/[0.04]">
                    <td className="py-1.5 pr-2" style={{ paddingLeft: `${0.75 + g.depth * 1}rem` }}>
                      <span className={g.depth === 0 ? 'font-semibold' : ''}>{g.name}</span>
                      <span className="block text-[11px] text-[#86868B]">{g.why}{g.unmapped ? ' — check it' : ''}</span>
                    </td>
                    <td className="w-72 px-3 py-1.5">{lineSelect(g, 'groups')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          <section className="ci-data-panel overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <caption className="px-3 pt-3 text-left text-xs font-bold uppercase tracking-[0.08em] text-[#6E6E73]">Ledgers</caption>
              <tbody>
                {data.ledgers.filter(l => !words || `${l.name} ${l.group_name}`.toLowerCase().includes(words)).map(l => (
                  <tr key={l.id} className="border-t border-[#1D1D1F]/[0.04]">
                    <td className="px-3 py-1.5">
                      <span>{l.name}</span>
                      <span className="block text-[11px] text-[#86868B]">{l.group_name} · {l.why}{l.unmapped ? ' — check it' : ''}</span>
                    </td>
                    <td className="w-72 px-3 py-1.5">{lineSelect(l, 'ledgers')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </div>
      )}
      <Modal open={confirming} onClose={() => setConfirming(false)} title="Confirm the mapping"
        footer={<><Button variant="secondary" onClick={() => setConfirming(false)}>Cancel</Button><Button onClick={confirm} disabled={busy}>Confirm</Button></>}>
        <div className="space-y-3 text-sm">
          <p>You confirm that every group and ledger stands in the right line of {data?.template.label}. Your name and the time are recorded; a later change asks for confirmation again.</p>
          <Field label="Reviewed with (optional)"><Input value={note} maxLength={500} onChange={e => setNote(e.target.value)} placeholder="The CA's name or firm" /></Field>
        </div>
      </Modal>
    </ReportFrame>
  );
}
