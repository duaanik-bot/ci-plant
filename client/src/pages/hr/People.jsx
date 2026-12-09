// HR → People: the register of everyone on the payroll — one row per person with their
// current pay setup — and the door to the person drawer (details, pay-setup history, bank,
// aliases, ERP-operator link, money). Spec §6–§7. Like every HR tab it takes { level }.
//
// A viewer reads the register and opens a drawer that cannot edit; an operator also gets
// "Add person" and an editable drawer. The server enforces the same; this only hides buttons.
//
// The list never carries a bank account: the register shows bank_last4 only (the full number
// reaches an operator's drawer, nowhere else). Pay figures are formatted here, never summed.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Plus } from 'lucide-react';
import { ActionMenu, Button, DataTable, Modal, ResetFilters, Select, rowMatches, useFilterReset, useToast } from '../../components/ui.jsx';
import { Link2 } from 'lucide-react';
import { FilterChip, FilterGroup, FilterRail } from '../../components/FilterChip.jsx';
import { hrApi, levelAtLeast, monthLabel } from '../../lib/hr.js';
import { OtDayPicker, Switch, holidayOn } from './PaySwitches.jsx';
import PayChannelSelect from './PayChannelSelect.jsx';
import PersonDrawer, { PERSON_STATUS, StatusPill, WORKER_TYPE, baseText, holidayText, numText, usePersonActions } from './PersonDrawer.jsx';
// Accounts adds people from here too (owner, 18 Nov 2026: "give the option in both areas"):
// the same short month form Payroll offers (person + pay from the settling month,
// POST /hr/people/for-month). Operators keep the full master drawer.
import NewPersonFromRow from './NewPersonFromRow.jsx';
import { plantMonth } from './RunLineDrawer.jsx';

// The register opens on active people only; Inactive and On leave are one chip away.
const DEFAULT_STATUS = ['active'];
const STATUS_CHIPS = ['active', 'exited', 'on_leave']; // Active · Inactive · On leave (then All)

// The "channel" chip for people with no pay channel at all. A string no real code can be.
const NO_CHANNEL = '\u0000none';

// FilterGroup keeps its chips on one line (shrink-0); on a phone a department rail of a dozen
// chips then runs off the screen. Letting the group shrink lets them wrap inside the rail.
const WRAP = '!shrink min-w-0';

// [[value, count], …] for one axis of the rail, by value.
function tally(rows, pick) {
  const counts = new Map();
  for (const r of rows) {
    const k = pick(r);
    if (k) counts.set(k, (counts.get(k) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])));
}

export default function People({ level }) {
  const canEdit = levelAtLeast(level, 'operator');
  // Accounts flips holiday / OT and uses the row menu (activate, deactivate, delete) too (2026-11-15).
  const canToggle = levelAtLeast(level, 'accounts');
  // Accounts' Add person: the short month form (see the import note above).
  const [newForMonth, setNewForMonth] = useState(false);
  const toast = useToast();
  // OT hours a day, set right in the list (Off · 6 h · 8 h · Other) — the person's current pay setup, switched in place.
  const [otBusy, setOtBusy] = useState(null);
  const setOt = useCallback(async (r, h) => {
    const s = r.current_setup;
    if (!s || Number(s.ot_hours_per_day || 0) === h) return;
    setOtBusy(r.id);
    try {
      const res = await hrApi.setPaySwitches(r.id, s.id, h > 0 ? { overtime: true, ot_hours_per_day: h } : { overtime: false });
      const later = Array.isArray(res?.not_recalculated) ? res.not_recalculated : [];
      toast.success(`${r.name}: overtime ${h > 0 ? `${h} h a day` : 'off'}${res?.revision_from ? ` from ${monthLabel(res.revision_from)} on (${monthLabel(res.kept_month)} stays as paid)` : ''}`);
      if (later.length) toast.info(`${later.map(x => monthLabel(x.month)).join(', ')} not changed: send ${later.length === 1 ? 'it' : 'them'} back to draft to apply`);
      await load();
    } catch { /* refused — the central toast says why */ } finally { setOtBusy(null); }
  }, [toast]); // eslint-disable-line react-hooks/exhaustive-deps
  // Holiday pay on / off right in the list (2026-11-14), no questions: the current setup, or a revision from the first
  // open month when a finalised month used it.
  const [holBusy, setHolBusy] = useState(null);
  const flipHoliday = useCallback(async r => {
    const s = r.current_setup;
    if (!s) return;
    const on = !holidayOn(s);
    setHolBusy(r.id);
    try {
      const res = await hrApi.setPaySwitches(r.id, s.id, { holiday: on });
      toast.success(`${r.name}: holiday pay ${on ? 'on' : 'off'}${res?.revision_from ? ` from ${monthLabel(res.revision_from)} on (${monthLabel(res.kept_month)} stays as paid)` : ''}`);
      await load();
    } catch { /* refused — the central toast says why */ } finally { setHolBusy(null); }
  }, [toast]); // eslint-disable-line react-hooks/exhaustive-deps
  const [rows, setRows] = useState(null); // null until the first answer
  const [channels, setChannels] = useState([]);
  const [loadError, setLoadError] = useState(false);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState(DEFAULT_STATUS); // statuses shown; empty = all
  const [dept, setDept] = useState('');
  const [channel, setChannel] = useState('');
  const [noSetup, setNoSetup] = useState(false);
  const [drawer, setDrawer] = useState(null); // { id, seed, key } — id null = a new person
  const drawerKey = useRef(0);

  // The pay channels ride along only to turn a code into its label; if they cannot be read the
  // register still works and shows codes.
  const load = useCallback(async () => {
    try {
      const [people, chans] = await Promise.all([hrApi.people(), hrApi.payChannels().catch(() => null)]);
      setRows(Array.isArray(people) ? people : []);
      if (Array.isArray(chans)) setChannels(chans);
      setLoadError(false);
    } catch {
      setLoadError(true); // the central toast has the reason; the last list stays on screen
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const labelOf = useMemo(() => {
    const byCode = new Map(channels.map(c => [c.code, c.label || c.code]));
    return code => (code ? (byCode.get(code) || code) : '');
  }, [channels]);

  const all = useMemo(() => rows || [], [rows]);
  const searched = useMemo(() => (q.trim()
    ? all.filter(r => rowMatches(r, q, `${labelOf(r.pay_channel)} ${holidayText(r.current_setup)}`))
    : all), [all, q, labelOf]);
  // status is the list of chips on (empty = everyone).
  const filtered = useMemo(() => searched.filter(r => (!status.length || status.includes(r.status))
    && (!dept || (r.department || '') === dept)
    && (!channel || (channel === NO_CHANNEL ? !r.pay_channel : r.pay_channel === channel))
    && (!noSetup || !r.current_setup)), [searched, status, dept, channel, noSetup]);

  const filters = useFilterReset([
    [q, setQ, '', 'search'],
    [status, setStatus, DEFAULT_STATUS, 'status'],
    [dept, setDept, '', 'department'],
    [channel, setChannel, '', 'channel'],
    [noSetup, setNoSetup, false, 'no pay setup'],
  ]);

  const statusCounts = useMemo(() => {
    const c = {};
    for (const r of all) c[r.status] = (c[r.status] || 0) + 1;
    return c;
  }, [all]);
  const depts = useMemo(() => tally(all, r => (r.department || '').trim()), [all]);
  const chans = useMemo(() => tally(all, r => r.pay_channel), [all]);
  const unchannelled = useMemo(() => all.filter(r => !r.pay_channel).length, [all]);
  const unset = useMemo(() => all.filter(r => !r.current_setup).length, [all]);

  // Activate / Deactivate / Duplicate / Delete from the row menu; a copy opens in its own drawer.
  const actions = usePersonActions(level, {
    onDone: (kind, result) => {
      load();
      if (kind === 'duplicate' && result?.id != null) setDrawer({ id: result.id, seed: result, key: ++drawerKey.current });
    },
  });

  // Sub-accounts (2026-11-15): "Gangadhari is the sub account of Jiut". A sub-account keeps its own line; what its pay
  // cannot cover is taken from the main account's pay. Set from the row menu.
  const byId = useMemo(() => new Map(all.map(p => [p.id, p])), [all]);
  const subsOf = useMemo(() => {
    const m = new Map();
    for (const p of all) if (p.parent_id != null) m.set(p.parent_id, [...(m.get(p.parent_id) || []), p]);
    return m;
  }, [all]);
  const [linking, setLinking] = useState(null); // { person, parent }
  const [linkBusy, setLinkBusy] = useState(false);
  const saveLink = async () => {
    if (!linking) return;
    setLinkBusy(true);
    try {
      const res = await hrApi.setParent(linking.person.id, linking.parent ? Number(linking.parent) : null);
      const main = linking.parent ? byId.get(Number(linking.parent)) : null;
      const months = Array.isArray(res?.months) ? res.months : [];
      toast.success(`${linking.person.name}: ${main ? `sub-account of ${main.name}` : 'its own account again'}${months.length ? ` — ${months.map(monthLabel).join(', ')} worked out again` : ''}`);
      setLinking(null);
      await load();
    } catch { /* refused — the central toast says why */ } finally { setLinkBusy(false); }
  };
  const rowItems = useCallback(r => [
    ...actions.items(r),
    ...(canToggle && !r.pay_hidden && !subsOf.has(r.id) ? [{ key: 'parent', label: r.parent_id != null ? 'Change main account…' : 'Make sub-account of…', icon: Link2,
      onClick: () => setLinking({ person: r, parent: r.parent_id != null ? String(r.parent_id) : '' }) }] : []),
  ], [actions.items, canToggle, subsOf]); // eslint-disable-line react-hooks/exhaustive-deps

  const openPerson = useCallback(r => setDrawer({ id: r.id, seed: r, key: ++drawerKey.current }), []);
  const addPerson = () => setDrawer({ id: null, seed: null, key: ++drawerKey.current });

  const columns = useMemo(() => [
    { key: 'code', label: 'Code', card: 'subtitle',
      render: r => <span className="font-mono text-xs font-semibold text-[#515154]">{r.code}</span>, export: r => r.code },
    { key: 'name', label: 'Name', card: 'title', export: r => r.name,
      render: r => (
        <button type="button" onClick={() => openPerson(r)} className="block max-w-[240px] text-left">
          <span className="block truncate text-sm font-semibold text-[#1D1D1F] hover:text-[#007AFF]">{r.name}</span>
          {r.designation && <span className="block truncate text-[11px] text-[#86868B]">{r.designation}</span>}
          {r.parent_id != null && <span className="block truncate text-[11px] font-semibold text-[#0064D2]">↳ Sub-account of {byId.get(r.parent_id)?.name || `#${r.parent_id}`}</span>}
          {subsOf.has(r.id) && <span className="block truncate text-[11px] font-semibold text-[#0064D2]">+ {subsOf.get(r.id).map(s => s.name).join(', ')} (sub-account)</span>}
        </button>
      ) },
    { key: 'department', label: 'Department', render: r => r.department || '—', export: r => r.department || '' },
    { key: 'channel', label: 'Channel', card: 'detail', sortValue: r => labelOf(r.pay_channel),
      render: r => (canToggle && !r.pay_hidden
        ? <PayChannelSelect personId={r.id} name={r.name} value={r.pay_channel} channels={channels} onChanged={() => load()} />
        : labelOf(r.pay_channel) || '—'), export: r => labelOf(r.pay_channel) },
    { key: 'worker_type', label: 'Type', render: r => WORKER_TYPE[r.worker_type] || r.worker_type || '—',
      export: r => WORKER_TYPE[r.worker_type] || r.worker_type || '' },
    { key: 'status', label: 'Status', card: 'status', sortValue: r => PERSON_STATUS[r.status]?.label || r.status,
      render: r => <StatusPill status={r.status} />, export: r => PERSON_STATUS[r.status]?.label || r.status || '' },
    { key: 'base', label: 'Current base', align: 'right', card: 'metric',
      sortValue: r => (r.current_setup && r.current_setup.pay_basis !== 'contract' ? r.current_setup.base : null),
      render: r => (r.current_setup
        ? <span className="whitespace-nowrap">{baseText(r.current_setup)}</span>
        : <span className="whitespace-nowrap rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-bold text-amber-700">No pay setup</span>),
      export: r => (r.current_setup ? baseText(r.current_setup) : 'No pay setup') },
    { key: 'ot', label: 'OT hours a day', align: 'right', card: 'metric',
      sortValue: r => r.current_setup?.ot_hours_per_day ?? null,
      render: r => (canToggle && r.current_setup
        ? <span onClick={e => e.stopPropagation()}><OtDayPicker size="sm" value={r.current_setup.ot_hours_per_day} disabled={otBusy === r.id} onPick={h => setOt(r, h)} /></span>
        : numText(r.current_setup?.ot_hours_per_day)),
      export: r => (Number(r.current_setup?.ot_hours_per_day || 0) > 0 ? numText(r.current_setup.ot_hours_per_day) : 'Off') },
    { key: 'holiday', label: 'Holiday', card: 'detail', sortValue: r => holidayText(r.current_setup),
      render: r => (canToggle && r.current_setup ? (
        <span className="flex items-center gap-2 whitespace-nowrap" onClick={e => e.stopPropagation()}>
          <Switch on={holidayOn(r.current_setup)} disabled={holBusy === r.id} label={`Holiday pay for ${r.name}`} onClick={() => flipHoliday(r)} />
          <span className="text-[11px] text-[#6E6E73]">{holidayText(r.current_setup)}</span>
        </span>
      ) : <span className="whitespace-nowrap">{holidayText(r.current_setup)}</span>), export: r => holidayText(r.current_setup) },
    { key: 'bank_last4', label: 'Bank', card: 'detail',
      render: r => (r.bank_last4 ? <span className="whitespace-nowrap font-mono text-xs">•••• {r.bank_last4}</span> : '—'),
      export: r => (r.bank_last4 ? `****${r.bank_last4}` : '') },
    ...(canToggle ? [{ key: '_actions', label: '', sortable: false, card: 'actions', align: 'right',
      render: r => <ActionMenu items={rowItems(r)} label={`Actions for ${r.name}`} /> }] : []),
  ], [labelOf, openPerson, canEdit, canToggle, channels, load, actions.items, rowItems, byId, subsOf, otBusy, setOt, holBusy, flipHoliday]);

  const empty = loadError && rows == null ? 'The people list could not be loaded.'
    : all.length === 0 ? 'No people yet.' : 'No one matches these filters.';

  return (
    <div>
      <FilterRail className="mb-2">
        <FilterGroup label="Status" divider={false} className={WRAP}>
          {STATUS_CHIPS.map(key => (
            <FilterChip key={key} label={PERSON_STATUS[key].label} count={statusCounts[key] || 0} on={status.includes(key)}
              onClick={() => setStatus(cur => (cur.includes(key) ? cur.filter(k => k !== key) : [...cur, key]))} />
          ))}
          <FilterChip label="All" count={all.length} on={status.length === 0} onClick={() => setStatus([])} />
        </FilterGroup>
        {depts.length > 0 && (
          <FilterGroup label="Department" className={WRAP}>
            {depts.map(([name, n]) => (
              <FilterChip key={name} label={name} count={n} on={dept === name}
                onClick={() => setDept(cur => (cur === name ? '' : name))} />
            ))}
          </FilterGroup>
        )}
        {(chans.length > 0 || unchannelled > 0) && (
          <FilterGroup label="Channel" className={WRAP}>
            {chans.map(([code, n]) => (
              <FilterChip key={code} label={labelOf(code)} count={n} on={channel === code}
                onClick={() => setChannel(cur => (cur === code ? '' : code))} />
            ))}
            {unchannelled > 0 && (
              <FilterChip label="No channel" count={unchannelled} on={channel === NO_CHANNEL}
                onClick={() => setChannel(cur => (cur === NO_CHANNEL ? '' : NO_CHANNEL))} />
            )}
          </FilterGroup>
        )}
        <FilterGroup label="Only" className={WRAP}>
          <FilterChip label="No pay setup" icon={AlertTriangle} count={unset} on={noSetup}
            tone="border-amber-300 bg-amber-100 text-amber-800" countTone="bg-white/70"
            title="People a payroll run cannot be submitted for until they have a pay setup"
            onClick={() => setNoSetup(v => !v)} />
        </FilterGroup>
        <div className="ml-auto flex items-center gap-2">
          <ResetFilters filters={filters} shown={filtered.length} total={all.length} />
          {canEdit && <Button size="sm" onClick={addPerson}><Plus size={14} /> Add person</Button>}
          {canToggle && !canEdit && (
            <Button size="sm" title={`Add a new person paid from ${monthLabel(plantMonth())} on, until they are deactivated`}
              onClick={() => setNewForMonth(true)}>
              <Plus size={14} /> Add person
            </Button>
          )}
        </div>
      </FilterRail>

      {loadError && (
        <div className="mb-2 flex flex-wrap items-center gap-2 rounded-2xl border border-red-200 bg-red-50 px-4 py-2.5 text-sm font-medium text-red-700">
          <AlertTriangle size={16} className="shrink-0" />
          <span className="min-w-0 flex-1">
            Couldn’t reach the server — {rows ? 'showing the last list loaded.' : 'the people list can’t load.'}
          </span>
          <Button size="sm" variant="secondary" onClick={load}>Try again</Button>
        </div>
      )}

      {rows == null && !loadError ? (
        <div className="p-8 text-sm text-slate-400">Loading people…</div>
      ) : (
        <DataTable
          columns={columns}
          rows={filtered}
          empty={empty}
          searchValue={q}
          onSearchChange={setQ}
          searchPlaceholder="Search name, code, department, designation…"
          defaultSort={{ key: 'name', dir: 'asc' }}
          onRowClick={openPerson}
          exportName="HR People"
          exportSubtitle="HR & Payroll · People register"
          exportMeta={() => [
            `Status: ${status.length ? status.map(k => PERSON_STATUS[k]?.label || k).join(', ') : 'All'}`,
            dept && `Department: ${dept}`,
            channel && `Channel: ${channel === NO_CHANNEL ? 'none' : labelOf(channel)}`,
            noSetup && 'Only people without a pay setup',
          ]}
        />
      )}

      {actions.node}
      {linking && (
        <Modal open size="md" onClose={() => setLinking(null)} title={`${linking.person.name} — main account`}>
          <p className="mb-2 text-sm text-[#515154]">
            A sub-account keeps its own bill and pay. Whatever its pay cannot cover — its advance or loan instalment — is taken
            from the main account’s pay the same month, and both show together.
          </p>
          <Select value={linking.parent} placeholder="No main account (its own account)"
            options={all.filter(p => p.id !== linking.person.id && p.parent_id == null && p.status === 'active' && !p.pay_hidden)
              .map(p => ({ value: String(p.id), label: [p.name, p.code, p.department].filter(Boolean).join(' · ') }))}
            onChange={e => setLinking(l => ({ ...l, parent: e.target.value || '' }))} />
          <div className="mt-3 flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setLinking(null)}>Cancel</Button>
            <Button onClick={saveLink} disabled={linkBusy}>{linkBusy ? 'Saving…' : 'Save'}</Button>
          </div>
        </Modal>
      )}
      {drawer && (
        <PersonDrawer key={drawer.key} id={drawer.id} seed={drawer.seed} level={level} channels={channels}
          onClose={() => setDrawer(null)} onChanged={load} />
      )}
      {newForMonth && (
        <Modal open size="xl" onClose={() => setNewForMonth(false)} title={`New person — from ${monthLabel(plantMonth())}`}>
          <NewPersonFromRow month={plantMonth()} people={all} onCancel={() => setNewForMonth(false)}
            onCreated={async made => {
              setNewForMonth(false);
              toast.success(`${made?.name || 'The new person'} (${made?.code || ''}) added — on the payroll from ${monthLabel(plantMonth())}`);
              await load();
            }} />
        </Modal>
      )}
    </div>
  );
}
