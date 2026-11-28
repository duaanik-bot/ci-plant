// LedgerMasterFields: the ledger master inside the ledger form (design 2026-11-20 §6.1, §8.1; master design row B1): GST and tax (GSTIN,
// PAN, state, GST registration type, TDS rule, tax role), credit and MSME (credit days, credit limit, MSME category, Udyam number), and
// reporting (tags, report line, cash-flow class, the dimensions a line on the ledger starts with).
//
//   <LedgerMasterFields book={book} ledger={ledger} isParty={…} value={master} onChange={patch => …} onLoaded={form => …} problems={problems} />
//
// It reads what it needs itself, once, when the form opens: the ledger's master (GET /general-accounting/ledgers/:id/master; none for a new
// ledger), the state codes and the book's TDS rules (GET …/planning-choices) and the book's dimensions (GET …/dimensions). It hands the
// master's starting form up (onLoaded) so the ledger form sends only what changed (planning.js gaMasterBody); until it has come the ledger
// form sends no master field at all, so a save made early undoes nothing. A GSTIN typed in full fills a blank PAN and state, as the server
// does. What is unusual is said as a warning and never stops the save (an MSME category without its Udyam number, say).
import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { api } from '../../../api.js';
import { Field, Input, Select } from '../../ui.jsx';
import { FieldError } from '../SetupParts.jsx';
import DimsPicker from './DimsPicker.jsx';
import {
  GA_CASH_FLOW_CLASSES, GA_GST_REGISTRATIONS, GA_MSME_CATEGORIES, GA_TAX_ROLES, gaMasterFormOf, gaMasterWarnings, gaPanOfGstinText,
  gaStateOfGstinText,
} from '../../../lib/general-accounting/planning.js';

function Section({ title, summary, open, onToggle, children }) {
  const Caret = open ? ChevronDown : ChevronRight;
  return (
    <div className="rounded-2xl border border-[#1D1D1F]/[0.06] bg-white/50">
      <button type="button" onClick={onToggle} aria-expanded={open} className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left">
        <span className="flex items-center gap-1.5 text-sm font-semibold text-[#1D1D1F]"><Caret size={14} className="text-slate-400" />{title}</span>
        {!open && summary && <span className="min-w-0 truncate text-xs text-slate-500">{summary}</span>}
      </button>
      {open && <div className="grid gap-3 border-t border-[#1D1D1F]/[0.05] px-3 py-3 sm:grid-cols-2">{children}</div>}
    </div>
  );
}

const optionsOf = list => list.map(item => ({ value: item.key, label: item.label }));

export default function LedgerMasterFields({ book, ledger, isParty = false, value, onChange, onLoaded, problems = {} }) {
  const [choices, setChoices] = useState({ states: [], tds_rules: [] });
  const [dimensions, setDimensions] = useState([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [open, setOpen] = useState({ tax: true, credit: false, reporting: false });

  useEffect(() => {
    let live = true;
    api.get(`/general-accounting/books/${book.id}/planning-choices`).then(a => { if (live) setChoices(a); }).catch(() => {});
    api.get(`/general-accounting/books/${book.id}/dimensions`).then(a => { if (live) setDimensions(a.dimensions); }).catch(() => {});
    if (ledger?.id) {
      api.get(`/general-accounting/ledgers/${ledger.id}/master`)
        .then(a => { if (live) onLoaded?.(gaMasterFormOf(a.master)); })
        .catch(() => { if (live) setLoadFailed(true); });
    } else {
      onLoaded?.(gaMasterFormOf(null));
    }
    return () => { live = false; };
    // Read once, when the form opens for this ledger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.id, ledger?.id]);

  const form = value;
  const warnings = useMemo(() => (form ? gaMasterWarnings(form, { isParty }) : []), [form, isParty]);
  if (!form) {
    return (
      <p className="rounded-xl bg-[#1D1D1F]/[0.03] px-3 py-2 text-xs text-slate-500">
        {loadFailed ? "The GST, credit and reporting details didn't load, so they are left as they are." : 'Loading the GST, credit and reporting details…'}
      </p>
    );
  }
  const set = patch => onChange?.(patch);
  const typeGstin = text => {
    const patch = { gstin: text };
    const pan = gaPanOfGstinText(text);
    const state = gaStateOfGstinText(text);
    if (pan && !form.pan.trim()) patch.pan = pan;
    if (state && !form.state_code) patch.state_code = state;
    set(patch);
  };
  const toggle = key => setOpen(o => ({ ...o, [key]: !o[key] }));
  const tdsOptions = choices.tds_rules.map(r => ({ value: r.rule_key, label: r.rule_key, hint: r.active ? r.title : `${r.title} (not active yet)`, search: `${r.rule_key} ${r.title}` }));
  const stateOptions = choices.states.map(s => ({ value: s.code, label: `${s.code} · ${s.name}`, search: `${s.code} ${s.name}` }));
  const taxSummary = [form.gstin || (isParty ? 'No GSTIN' : ''), form.tds_rule_key, form.tax_role && GA_TAX_ROLES.find(r => r.key === form.tax_role)?.label].filter(Boolean).join(' · ');
  const creditSummary = [form.credit_days !== '' && `${form.credit_days} days`, form.credit_limit && `limit ₹${form.credit_limit}`,
    form.msme_category && `MSME ${form.msme_category}`].filter(Boolean).join(' · ');
  const reportingSummary = [form.tags, form.cash_flow_class, Object.keys(form.default_dims ?? {}).length ? 'default dimensions set' : ''].filter(Boolean).join(' · ');

  return (
    <div className="space-y-2">
      <Section title="GST and tax" summary={taxSummary} open={open.tax} onToggle={() => toggle('tax')}>
        <Field label="GSTIN">
          <Input value={form.gstin} maxLength={15} className="font-mono uppercase" placeholder="15 characters" onChange={e => typeGstin(e.target.value)} />
          <FieldError>{problems.gstin}</FieldError>
        </Field>
        <Field label="PAN" hint="Left blank, it is the GSTIN's.">
          <Input value={form.pan} maxLength={10} className="font-mono uppercase" onChange={e => set({ pan: e.target.value })} />
          <FieldError>{problems.pan}</FieldError>
        </Field>
        <Field label="State" hint="Left blank, it is the GSTIN's.">
          <Select options={stateOptions} value={form.state_code} placeholder="Choose the state…" onChange={e => set({ state_code: e.target.value ?? '' })} />
          <FieldError>{problems.state_code}</FieldError>
        </Field>
        <Field label="GST registration">
          <Select options={optionsOf(GA_GST_REGISTRATIONS)} value={form.gst_registration} placeholder="Regular, if it has a GSTIN"
            onChange={e => set({ gst_registration: e.target.value ?? '' })} />
          <FieldError>{problems.gst_registration}</FieldError>
        </Field>
        <Field label="TDS on its bills" hint="The rule a bill from this party takes TDS by (Compliance keeps the rules).">
          {tdsOptions.length ? (
            <Select options={tdsOptions} value={form.tds_rule_key} placeholder="No TDS rule"
              renderOption={item => (
                <span className="flex min-w-0 items-baseline justify-between gap-3">
                  <span className="min-w-0 truncate font-mono text-xs font-medium">{item.label}</span>
                  <span className="shrink-0 truncate text-[11px] font-normal text-slate-400">{item.hint}</span>
                </span>
              )}
              onChange={e => set({ tds_rule_key: e.target.value ?? '' })} />
          ) : (
            <Input value={form.tds_rule_key} className="font-mono uppercase" placeholder="e.g. IN.TDS.393.RENT" onChange={e => set({ tds_rule_key: e.target.value })} />
          )}
          <FieldError>{problems.tds_rule_key}</FieldError>
        </Field>
        <Field label="Tax role" hint="For a tax ledger: which tax it holds.">
          <Select options={optionsOf(GA_TAX_ROLES)} value={form.tax_role} placeholder="Not a tax ledger" onChange={e => set({ tax_role: e.target.value ?? '' })} />
          <FieldError>{problems.tax_role}</FieldError>
        </Field>
      </Section>

      <Section title="Credit and MSME" summary={creditSummary} open={open.credit} onToggle={() => toggle('credit')}>
        <Field label="Credit days">
          <Input value={form.credit_days} inputMode="numeric" placeholder="e.g. 30" onChange={e => set({ credit_days: e.target.value })} />
          <FieldError>{problems.credit_days}</FieldError>
        </Field>
        <Field label="Credit limit ₹" hint="Above it, a sales entry is warned, never stopped.">
          <Input value={form.credit_limit} inputMode="decimal" className="text-right tabular-nums" placeholder="0.00" onChange={e => set({ credit_limit: e.target.value })} />
          <FieldError>{problems.credit_limit_paise}</FieldError>
        </Field>
        <Field label="MSME category">
          <Select options={optionsOf(GA_MSME_CATEGORIES)} value={form.msme_category} placeholder="Not an MSME" onChange={e => set({ msme_category: e.target.value ?? '' })} />
          <FieldError>{problems.msme_category}</FieldError>
        </Field>
        <Field label="Udyam registration no.">
          <Input value={form.udyam_no} className="font-mono uppercase" placeholder="UDYAM-PB-03-0012345" onChange={e => set({ udyam_no: e.target.value })} />
          <FieldError>{problems.udyam_no}</FieldError>
        </Field>
      </Section>

      <Section title="Reporting" summary={reportingSummary} open={open.reporting} onToggle={() => toggle('reporting')}>
        <Field label="Tags" hint="Words to find and group it by, with commas.">
          <Input value={form.tags} placeholder="e.g. Premises, Utilities" onChange={e => set({ tags: e.target.value })} />
          <FieldError>{problems.tags}</FieldError>
        </Field>
        <Field label="Cash-flow class" hint="Where the cash flow statement puts money through it.">
          <Select options={optionsOf(GA_CASH_FLOW_CLASSES)} value={form.cash_flow_class} placeholder="Not set" onChange={e => set({ cash_flow_class: e.target.value ?? '' })} />
          <FieldError>{problems.cash_flow_class}</FieldError>
        </Field>
        <Field label="Report line" hint="The line of the statements it is shown under, when that is not its group.">
          <Input value={form.report_line} maxLength={100} onChange={e => set({ report_line: e.target.value })} />
          <FieldError>{problems.report_line}</FieldError>
        </Field>
        {dimensions.length > 0 && (
          <div className="sm:col-span-2">
            <span className="mb-1 block text-xs font-medium leading-snug text-slate-600">A line on this ledger starts with</span>
            <div className="flex flex-wrap gap-2">
              <DimsPicker dimensions={dimensions} dims={form.default_dims} lineKey="master" label="default" compact={false}
                onChange={next => set({ default_dims: next })} />
            </div>
            <FieldError>{problems.default_dims}</FieldError>
          </div>
        )}
      </Section>
      {warnings.map(w => <p key={w} className="rounded-xl bg-amber-50 px-3 py-1.5 text-xs text-amber-800">{w}</p>)}
    </div>
  );
}
