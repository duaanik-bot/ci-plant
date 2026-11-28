// Compliance › Tax profile: who the book is to the tax departments (design §8.3) — GSTIN, PAN, TAN, state, filing frequency,
// e-invoicing, TDS deductor, TCS collector, turnover band — each with where it comes from (the profile, or the book's billing entity
// as a default) and every unknown said as "To confirm". Each part opens its statutory form (a modal): GST registration, PAN details,
// Company TDS details, Company TCS details.
//
//   GET /general-accounting/books/:bookId/tax-profile
import useReport from '../useReport.js';
import { LoadNotice } from '../ReportParts.jsx';
import { Button } from '../../ui.jsx';
import { GA_AATO_BANDS, GA_EINVOICE, GA_FILING, GA_YES_NO, gaLabelOf } from '../../../lib/general-accounting/compliance.js';
import { Note, useCompliance } from './parts.jsx';

const FROM = { profile: 'Set in the profile', billing_entity: 'From the billing entity (a default)' };

function Line({ label, value, from, confirm }) {
  return (
    <div className="grid grid-cols-[12rem_1fr] gap-3 border-b border-[#1D1D1F]/[0.04] py-2 last:border-0">
      <dt className="text-sm text-slate-500">{label}</dt>
      <dd className="text-sm">
        {value ? <span className="font-medium">{value}</span> : <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-800">To confirm</span>}
        {confirm && value && <span className="ml-2 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-800">To confirm</span>}
        {from && value && <span className="ml-2 text-xs text-slate-400">{FROM[from]}</span>}
      </dd>
    </div>
  );
}

export default function ProfileTab() {
  const { book, can, version, openStatutory } = useCompliance();
  const { data, failed, reload } = useReport(`/general-accounting/books/${book.id}/tax-profile`, version);
  const e = data?.effective;
  const may = can('compliance') || can('admin');
  const part = (title, id, children) => (
    <section className="rounded-2xl border border-[#1D1D1F]/[0.07] bg-white/70 p-4">
      <div className="mb-2 flex items-center justify-between gap-3">
        <h4 className="font-semibold">{title}</h4>
        {may && <Button size="sm" variant="secondary" onClick={() => openStatutory(id)}>Alter</Button>}
      </div>
      <dl>{children}</dl>
    </section>
  );
  return (
    <div className="space-y-4">
      <LoadNotice failed={failed} shown={Boolean(data)} what="the tax profile" onRetry={reload} />
      {data?.to_confirm?.length > 0 && <Note tone="warn">To confirm: {data.to_confirm.map(t => t.message).join(' · ')}.</Note>}
      {e && (
        <div className="grid gap-4 lg:grid-cols-2">
          {part('GST registration', 'gst-registration', <>
            <Line label="GSTIN" value={e.gstin && <span className="font-mono">{e.gstin}</span>} from={data.from.gstin} />
            <Line label="State" value={e.state_code && `${e.state_code} · ${e.state_name || ''}`} from={data.from.state_code} />
            <Line label="GST filing" value={e.gst_filing !== 'unknown' && gaLabelOf(GA_FILING, e.gst_filing)} />
            <Line label="e-Invoicing" value={e.einvoice !== 'unknown' && gaLabelOf(GA_EINVOICE, e.einvoice)} />
            <Line label="Turnover band" value={e.aato_band && gaLabelOf(GA_AATO_BANDS, e.aato_band)} />
          </>)}
          {part('PAN details', 'company-pan', <>
            <Line label="Legal name" value={e.legal_name} from={data.from.legal_name} />
            <Line label="PAN" value={e.pan && <span className="font-mono">{e.pan}</span>} from={data.from.pan} />
            <Line label="Address" value={e.address} from={e.address ? 'billing_entity' : null} />
          </>)}
          {part('Company TDS details', 'company-tds', <>
            <Line label="Deducts TDS" value={e.tds_deductor !== 'unknown' && gaLabelOf(GA_YES_NO, e.tds_deductor)} />
            <Line label="TAN" value={e.tan && <span className="font-mono">{e.tan}</span>} />
          </>)}
          {part('Company TCS details', 'company-tcs', <>
            <Line label="Collects TCS" value={e.tcs_collector !== 'unknown' && gaLabelOf(GA_YES_NO, e.tcs_collector)} />
          </>)}
        </div>
      )}
      {e?.notes && <Note tone="quiet">{e.notes}</Note>}
    </div>
  );
}
