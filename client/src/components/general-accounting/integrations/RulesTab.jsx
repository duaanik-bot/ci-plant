// Integrations › Rules (design 2026-11-20 §8.4): one source's posting rule for this book — its ledger mapping, default dimensions, first
// day, mode and auto limit — with every saved version. The fields come from the source itself (the server's descriptors), so a source
// shows exactly what it needs. Nothing is on until someone switches it on, and switching on asks for every required ledger. The post mode,
// its auto limit and a confirmed valuation are an Admin's (the server refuses them to anyone else; the screen says so). Ctrl+A saves.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../../../api.js';
import { Button, Checkbox, ConfirmDialog, Field, Input, Select, Textarea, useToast } from '../../ui.jsx';
import LedgerPicker, { useBookLedgers } from '../LedgerPicker.jsx';
import Drawer from '../shell/Drawer.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import {
  GA_INT_MODES, gaIntMapKeys, gaIntMappingToSave, gaIntMissing, gaIntModeOf, gaIntRateText, gaIntRateTyped, gaIntRuleSummary, gaIntRupeesTyped,
} from '../../../lib/general-accounting/integrations.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { LoadFailed, Panel, useInt, useIntData } from './parts.jsx';

const when = at => (at ? new Date(at).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');

export default function RulesTab() {
  const { book, version, source, setSource } = useInt();
  const { data } = useIntData(`/general-accounting/integrations/sources?book=${book.id}`, version);
  const sources = data?.sources ?? [];
  const current = source && sources.some(s => s.type === source) ? source : sources[0]?.type ?? null;
  return (
    <div className="grid gap-4 lg:grid-cols-[15rem_minmax(0,1fr)]">
      <nav aria-label="Sources" className="ci-form-panel h-fit p-2">
        {sources.map(s => (
          <button key={s.type} type="button" onClick={() => setSource(s.type)}
            className={`flex w-full flex-col rounded-xl px-3 py-2 text-left transition-colors ${s.type === current ? 'bg-white shadow-[0_2px_8px_rgba(29,29,31,0.10)]' : 'hover:bg-[#1D1D1F]/[0.04]'}`}>
            <span className="text-sm font-semibold text-[#1D1D1F]">{s.label}</span>
            <span className={`text-[11px] ${s.rule?.enabled ? 'text-emerald-700' : 'text-[#86868B]'}`}>{s.module} · {gaIntRuleSummary(s.rule)}</span>
          </button>
        ))}
      </nav>
      {current ? <RuleEditor key={`${book.id}:${current}`} type={current} /> : <p className="text-sm text-slate-500">Loading the sources…</p>}
    </div>
  );
}

// A rule as the editor holds it while it is typed: text boxes as text, the mapping as edited.
const draftOf = rule => ({
  name: rule.name ?? '', enabled: rule.enabled === true, mode: rule.mode ?? 'review',
  auto_limit: rule.auto_limit_paise == null ? '' : String(rule.auto_limit_paise / 100), post_from: rule.post_from ?? '',
  mapping: rule.mapping ?? {}, default_dims: rule.default_dims ?? {}, notes: rule.notes ?? '', reason: '', confirm_valuation: false,
});

function RuleEditor({ type }) {
  const { book, can, version, bump } = useInt();
  const toast = useToast();
  const { data, failed, reload } = useIntData(`/general-accounting/integrations/rule?book=${book.id}&source_type=${type}`, version);
  const dims = useIntData(`/general-accounting/integrations/dimensions?book=${book.id}`, version).data?.dimensions ?? [];
  const { ledgers } = useBookLedgers(book.id);
  const [draft, setDraft] = useState(null);
  const [problems, setProblems] = useState([]);
  const [saving, setSaving] = useState(false);
  const [compare, setCompare] = useState(null);
  const ruleKey = data ? `${data.rule.id}:${data.rule.version}` : null;
  useEffect(() => { if (data) { setDraft(draftOf(data.rule)); setProblems(data.problems ?? []); } }, [ruleKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const source = data?.source;
  const rule = data?.rule;
  const mayEdit = can('integrate');
  const isAdmin = can('admin');
  const missing = useMemo(() => (source && draft ? gaIntMissing(source.fields, draft.mapping) : []), [source, draft]);
  const set = patch => setDraft(d => ({ ...d, ...patch }));
  const setMap = (key, value) => setDraft(d => ({ ...d, mapping: { ...d.mapping, [key]: value } }));

  const [doubleBooking, setDoubleBooking] = useState(null);   // the server's sentence: General Accounting's own entries book these too
  const save = async ({ confirmDoubleBooking = false } = {}) => {
    if (!draft || saving || !mayEdit) return;
    const limit = gaIntRupeesTyped(draft.auto_limit);
    if (Number.isNaN(limit)) { toast?.error?.('The auto limit is an amount in rupees, like 50000 or 50,000.50.'); return; }
    setSaving(true);
    try {
      const out = await api.put('/general-accounting/integrations/rules', {
        book_id: book.id, source_type: type, version: rule.version, name: draft.name, enabled: draft.enabled, mode: draft.mode,
        auto_limit_paise: draft.mode === 'post' ? limit : rule.auto_limit_paise, post_from: draft.post_from || null,
        default_dims: Object.fromEntries(Object.entries(draft.default_dims).filter(([, v]) => v)),
        mapping: gaIntMappingToSave(source.fields, draft.mapping), notes: draft.notes || null, reason: draft.reason || null,
        confirm_valuation: draft.confirm_valuation || undefined, ...(confirmDoubleBooking ? { confirm_double_booking: true } : {}),
      });
      setProblems(out.problems ?? []);
      toast?.success?.(out.unchanged ? 'Nothing changed.' : `${out.rule.name} saved as version ${out.rule.version}.`);
      bump();
      await reload();
    } catch (e) {
      if (Array.isArray(e?.data?.problems)) setProblems(e.data.problems);
      // switching on a source whose documents the book already enters on its own forms (final review I4): an admin may confirm; anyone
      // else is told why (api.js leaves this refusal to the screen)
      if (e?.data?.code === 'GA_DOUBLE_BOOKING') {
        if (isAdmin) setDoubleBooking(e.message);
        else toast?.error?.(e.message);
      }
    } finally { setSaving(false); }
  };

  const keys = [{ key: 'Ctrl+A', label: 'Save the rule', run: save, inInputs: true, bar: true, when: () => mayEdit && !saving }];
  useGaHotkeys(keys, { scope: 'Integrations · Rule' });

  if (failed && !data) return <LoadFailed what="the rule" onRetry={reload} />;
  if (!data || !draft) return <p className="text-sm text-slate-500">Loading the rule…</p>;
  const mode = gaIntModeOf(draft.mode);
  return (
    <div className="space-y-4">
      <Panel title={source.label}>
        <p className="text-sm text-slate-600">{source.about}</p>
        {source.valuation && (
          <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
            <b>Valuation:</b> {source.valuation} {rule.needs_confirmation ? 'This basis needs a professional\'s confirmation before the books rely on it.'
              : `Confirmed by ${rule.confirmed_by ?? 'an Admin'}${rule.confirmation_note ? `: ${rule.confirmation_note}` : ''}.`}
          </p>
        )}
        {data.elsewhere && (
          <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
            {data.elsewhere.name} posts {source.label.toLowerCase()} already. A document that names no billing entity goes to one book only.
          </p>
        )}
      </Panel>

      <Panel title="How it posts">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name"><Input value={draft.name} onChange={e => set({ name: e.target.value })} disabled={!mayEdit} maxLength={120} /></Field>
          <Field label="First day it posts" hint={`Documents dated before it are left to the opening balances. Empty: the day the books begin (${data.books_begin}).`}>
            <Input type="date" value={draft.post_from} onChange={e => set({ post_from: e.target.value })} disabled={!mayEdit} />
          </Field>
        </div>
        <div className="mt-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-4" role="radiogroup" aria-label="Mode">
          {GA_INT_MODES.map(m => {
            const locked = m.key === 'post' && !isAdmin && rule.mode !== 'post';
            return (
              <button key={m.key} type="button" role="radio" aria-checked={draft.mode === m.key} disabled={!mayEdit || locked}
                onClick={() => set({ mode: m.key })} title={locked ? 'Posting automatically is set by a General Accounting Admin' : undefined}
                className={`rounded-2xl border px-3 py-2 text-left transition-colors disabled:opacity-50 ${draft.mode === m.key ? 'border-[#0A84FF] bg-[#E1EFFF]/60' : 'border-[#1D1D1F]/[0.08] bg-white/60 hover:bg-white'}`}>
                <span className="block text-sm font-semibold text-[#1D1D1F]">{m.label}</span>
                <span className="block text-[11px] leading-snug text-[#6E6E73]">{m.says}</span>
              </button>
            );
          })}
        </div>
        {draft.mode === 'post' && (
          <Field label="Auto limit (₹)" className="mt-3 w-64" hint={`Above it a voucher waits for an Approver. Empty: no limit.${rule.auto_limit_paise != null ? ` Now ${gaFormatINR(rule.auto_limit_paise)}.` : ''}`}>
            <Input inputMode="decimal" value={draft.auto_limit} onChange={e => set({ auto_limit: e.target.value })} disabled={!mayEdit || !isAdmin} />
          </Field>
        )}
        <p className="mt-2 text-xs text-[#86868B]">Mode now: {mode.label}. {mode.says}</p>
      </Panel>

      <Panel title="Ledgers">
        <div className="grid gap-3 md:grid-cols-2">
          {source.fields.map(f => (
            <MappingField key={f.key} field={f} value={draft.mapping[f.key]} onChange={v => setMap(f.key, v)} ledgers={ledgers} bookId={book.id}
              payChannels={data.pay_channels} disabled={!mayEdit} problem={problems.find(p => p.field === `mapping.${f.key}` || p.field.startsWith(`mapping.${f.key}.`))} />
          ))}
        </div>
      </Panel>

      {dims.length > 0 && (
        <Panel title="Dimensions on every line it posts">
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {dims.map(d => (
              <Field key={d.id} label={d.name}>
                <Select value={draft.default_dims[String(d.id)] ?? ''} disabled={!mayEdit} placeholder="None"
                  options={[{ value: '', label: 'None' }, ...d.values.map(v => ({ value: v.id, label: v.name }))]}
                  onChange={e => set({ default_dims: { ...draft.default_dims, [String(d.id)]: e.target.value === '' ? null : Number(e.target.value) } })} />
              </Field>
            ))}
          </div>
        </Panel>
      )}

      <Panel title="Save">
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Notes"><Textarea value={draft.notes} onChange={e => set({ notes: e.target.value })} disabled={!mayEdit} maxLength={2000} /></Field>
          <Field label="Why this change" hint="Kept with the version."><Textarea value={draft.reason} onChange={e => set({ reason: e.target.value })} disabled={!mayEdit} maxLength={500} /></Field>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-4">
          <Checkbox label="Switched on" checked={draft.enabled} disabled={!mayEdit || (missing.length > 0 && !draft.enabled)}
            onChange={e => set({ enabled: e.target.checked })} />
          {isAdmin && rule.needs_confirmation && source.valuation && (
            <Checkbox label="The CA has confirmed this valuation basis" checked={draft.confirm_valuation} onChange={e => set({ confirm_valuation: e.target.checked })} />
          )}
          <Button className="ml-auto" onClick={save} disabled={!mayEdit || saving}>{saving ? 'Saving…' : 'Save the rule (Ctrl+A)'}</Button>
        </div>
        {missing.length > 0 && <p className="mt-2 text-xs text-amber-700">To switch it on, choose: {missing.join(', ')}.</p>}
        {problems.length > 0 && (
          <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-red-700">{problems.map(p => <li key={`${p.field}:${p.message}`}>{p.message}</li>)}</ul>
        )}
        {!mayEdit && <p className="mt-2 text-xs text-[#86868B]">This login reads the rules; changing them needs the integrate right.</p>}
      </Panel>

      <Panel title={`Versions${rule.version ? ` · now ${rule.version}` : ''}`}>
        {data.versions.length === 0 ? <p className="text-sm text-slate-500">Not saved yet: nothing posts until it is set up and switched on.</p> : (
          <ol className="divide-y divide-[#1D1D1F]/[0.06]">
            {data.versions.map((v, i) => (
              <li key={v.id} className="flex flex-wrap items-baseline gap-x-3 py-1.5 text-sm">
                <span className="font-semibold tabular-nums">v{v.version}</span>
                <span className="text-[#6E6E73]">{v.created_by} · {when(v.created_at)}</span>
                {v.reason && <span className="text-[#1D1D1F]">{v.reason}</span>}
                {i + 1 < data.versions.length && (
                  <button type="button" className="ml-auto text-xs font-semibold text-brand-600 hover:underline"
                    onClick={() => setCompare({ now: v, before: data.versions[i + 1] })}>What changed</button>
                )}
              </li>
            ))}
          </ol>
        )}
      </Panel>
      <KeyBar bindings={keys} />
      <Drawer open={Boolean(compare)} onClose={() => setCompare(null)} title={compare ? `Version ${compare.before.version} → ${compare.now.version}` : ''}
        subtitle={compare ? `${compare.now.created_by} · ${when(compare.now.created_at)}` : null} width="lg">
        {compare && <VersionDiff before={compare.before.snapshot} after={compare.now.snapshot} fields={source.fields} ledgers={ledgers} />}
      </Drawer>
      <ConfirmDialog open={doubleBooking != null} onClose={() => setDoubleBooking(null)} danger title="Booked twice?" message={doubleBooking}
        confirmLabel="Turn it on anyway (admin)" onConfirm={() => { setDoubleBooking(null); save({ confirmDoubleBooking: true }); }} />
    </div>
  );
}

// One mapping field, drawn by its kind.
function MappingField({ field, value, onChange, ledgers, bookId, payChannels, disabled, problem }) {
  const hint = [field.hint, field.required === 'when_used' ? 'Needed when a document has it.' : null].filter(Boolean).join(' ');
  const label = <>{field.label}{field.required === true && <span className="text-brand-500"> *</span>}</>;
  let control;
  if (field.kind === 'ledger') {
    control = <LedgerPicker bookId={bookId} ledgers={ledgers} value={value ?? null} onChange={id => onChange(id)} disabled={disabled} placeholder="Choose a ledger…" />;
  } else if (field.kind === 'bool') {
    control = <Checkbox label="Yes" checked={value === true} disabled={disabled} onChange={e => onChange(e.target.checked)} />;
  } else if (field.kind === 'choice') {
    control = <Select value={value ?? field.default ?? ''} disabled={disabled} options={field.options.map(o => ({ value: o, label: o.charAt(0).toUpperCase() + o.slice(1) }))}
      onChange={e => onChange(e.target.value)} />;
  } else if (field.kind === 'rate_per_1000') {
    control = <RateBox value={value} onChange={onChange} disabled={disabled} />;
  } else if (field.kind === 'ledger_map') {
    const keys = gaIntMapKeys(field, payChannels);
    control = keys.length === 0 ? <p className="text-xs text-[#86868B]">{field.keys_from === 'pay_channels' ? 'HR has no pay channels yet.' : 'Nothing to map.'}</p> : (
      <div className="space-y-1.5">
        {keys.map(k => (
          <div key={k.key} className="grid grid-cols-[8rem_minmax(0,1fr)] items-center gap-2">
            <span className="truncate text-xs font-semibold text-[#6E6E73]" title={k.label}>{k.label}</span>
            <LedgerPicker bookId={bookId} ledgers={ledgers} value={value?.[k.key] ?? null} disabled={disabled} placeholder="The rule's default"
              onChange={id => onChange({ ...(value ?? {}), [k.key]: id })} />
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className={field.kind === 'ledger_map' ? 'md:col-span-2' : ''}>
      <Field label={label} hint={hint}>{control}</Field>
      {problem && <p className="mt-1 text-xs text-red-700">{problem.message}</p>}
    </div>
  );
}

function RateBox({ value, onChange, disabled }) {
  const [text, setText] = useState(gaIntRateText(value));
  useEffect(() => { setText(gaIntRateText(value)); }, [value]);
  const typed = gaIntRateTyped(text);
  return (
    <div>
      <Input inputMode="decimal" value={text} disabled={disabled} placeholder="₹ per 1,000 pieces"
        onChange={e => { setText(e.target.value); const p = gaIntRateTyped(e.target.value); if (p === null || Number.isInteger(p)) onChange(p); }} />
      {Number.isNaN(typed) && <p className="mt-1 text-xs text-red-700">Rupees with at most two decimals, like 850 or 850.50.</p>}
    </div>
  );
}

// What changed between two saved versions, field by field, ledgers by name.
function VersionDiff({ before, after, fields, ledgers }) {
  const name = id => (ledgers ?? []).find(l => l.id === id)?.name ?? (id == null ? '—' : `#${id}`);
  const show = (f, v) => {
    if (v == null || v === '') return '—';
    if (f?.kind === 'ledger') return name(v);
    if (f?.kind === 'ledger_map') return Object.entries(v).map(([k, id]) => `${k}: ${name(id)}`).join(', ') || '—';
    if (f?.kind === 'rate_per_1000') return `${gaFormatINR(v)} per 1,000`;
    return String(v);
  };
  const rows = [];
  for (const key of ['name', 'enabled', 'mode', 'auto_limit_paise', 'post_from', 'notes', 'needs_confirmation']) {
    const a = before?.[key];
    const b = after?.[key];
    if (JSON.stringify(a ?? null) !== JSON.stringify(b ?? null)) {
      const fmt = v => (key === 'auto_limit_paise' ? (v == null ? 'No limit' : gaFormatINR(v)) : v == null || v === '' ? '—' : String(v));
      rows.push([key.replace(/_paise$/, '').replace(/_/g, ' '), fmt(a), fmt(b)]);
    }
  }
  for (const f of fields) {
    const a = before?.mapping?.[f.key];
    const b = after?.mapping?.[f.key];
    if (JSON.stringify(a ?? null) !== JSON.stringify(b ?? null)) rows.push([f.label, show(f, a), show(f, b)]);
  }
  if (JSON.stringify(before?.default_dims ?? {}) !== JSON.stringify(after?.default_dims ?? {})) rows.push(['Dimensions', JSON.stringify(before?.default_dims ?? {}), JSON.stringify(after?.default_dims ?? {})]);
  if (!rows.length) return <p className="text-sm text-slate-500">Nothing in the rule changed.</p>;
  return (
    <table className="w-full text-sm">
      <thead><tr className="text-left text-[11px] uppercase tracking-wide text-[#86868B]"><th className="py-1">What</th><th>Before</th><th>After</th></tr></thead>
      <tbody>{rows.map(([what, a, b]) => (
        <tr key={what} className="border-t border-[#1D1D1F]/[0.06] align-top"><td className="py-1.5 pr-3 font-semibold capitalize">{what}</td><td className="pr-3 text-[#6E6E73]">{a}</td><td>{b}</td></tr>
      ))}</tbody>
    </table>
  );
}
