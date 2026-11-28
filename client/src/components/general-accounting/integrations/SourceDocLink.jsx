// SourceDocLink: the ERP document a voucher was posted from (design 2026-11-20 §8.4; master §8.8 "a voucher number opens the voucher drawer
// (… source ERP document …)"), for the voucher drawer to show. It asks GET /general-accounting/vouchers/:id/source and draws, for a voucher
// posted from the ERP, "From the ERP: Sales invoice CI-INV-0012" as a link that opens the document in its module (through the shell, so
// Esc comes back), with a warning when the document has changed or gone since; for a reversal, the document its original came from; and
// nothing at all for a voucher typed by hand.
//
//   <SourceDocLink voucherId={voucher.id} />     (VoucherDetail renders it under the voucher's facts: a wiring request of S4)
import { useEffect, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { api } from '../../../api.js';
import { gaIntIsAppPath } from '../../../lib/general-accounting/integrations.js';
import { useGaShell } from '../shell/context.js';

export default function SourceDocLink({ voucherId, className = '' }) {
  const shell = useGaShell();
  const [src, setSrc] = useState(null);
  useEffect(() => {
    let live = true;
    setSrc(null);
    if (voucherId == null) return undefined;
    api.get(`/general-accounting/vouchers/${voucherId}/source`).then(answer => { if (live) setSrc(answer); }).catch(() => {});
    return () => { live = false; };
  }, [voucherId]);
  if (!src?.source_type) return null;
  const warn = src.link && ['changed', 'deleted'].includes(src.link.status);
  return (
    <div className={`text-sm ${className}`}>
      <span className="text-[10px] font-bold uppercase tracking-wide text-[#86868B]">{src.module ? `From the ERP · ${src.module}` : 'Source'}</span>
      <div>
        {gaIntIsAppPath(src.url) ? (
          <button type="button" onClick={() => shell.open(src.url)} className="inline-flex items-center gap-0.5 font-semibold text-brand-600 hover:underline">
            {src.label}<ArrowUpRight size={12} aria-hidden />
          </button>
        ) : <span className="font-semibold">{src.label}</span>}
      </div>
      {warn && <div className="text-xs text-red-700">{src.link.message} — see Integrations › Exceptions.</div>}
    </div>
  );
}
