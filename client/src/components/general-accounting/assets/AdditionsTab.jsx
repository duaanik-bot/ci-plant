// AdditionsTab: what the books added to fixed assets (S10): every posted debit on a fixed-asset ledger in a period, with how much of it the
// register already holds, and "Register" to make the asset from it (the form opens with its voucher line, cost, date, vendor and category).
// One job: get every addition into the register. Props: { book, can, version, onOpenVoucher(id), onRegister(prefill) }
import { useMemo, useState } from 'react';
import { Button, DataTable, Field, Input, Select } from '../../ui.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { gaAssetDay, gaSpanText } from '../../../lib/general-accounting/assets.js';
import { gaReportEmpty } from '../../../lib/general-accounting/reports.js';
import useAssetsRead from './useAssetsRead.js';
import { LinkButton, Money, gaAssetExport } from './AssetParts.jsx';

export default function AdditionsTab({ book, can, version, onOpenVoucher, onRegister }) {
  const { from: fyFrom, to: fyTo } = useGaPeriod();
  const [period, setPeriod] = useState({ from: fyFrom, to: fyTo });
  const [show, setShow] = useState('open');
  const ok = /^\d{4}-\d{2}-\d{2}$/.test(period.from) && /^\d{4}-\d{2}-\d{2}$/.test(period.to) && period.from <= period.to;
  const { data, failed, reload } = useAssetsRead(ok ? `/general-accounting/assets/additions?${new URLSearchParams({ book: String(book.id), ...period })}` : null, version);
  const rows = useMemo(() => (data?.lines ?? []).filter(l => show === 'all' || l.left_paise > 0), [data, show]);
  const columns = [
    { key: 'voucher_date', label: 'Date', render: l => gaAssetDay(l.voucher_date), export: l => l.voucher_date },
    { key: 'number', label: 'Voucher', card: 'title', render: l => <LinkButton onClick={() => onOpenVoucher(l.voucher_id)}>{l.number}</LinkButton>, export: l => `${l.number} / ${l.line_no}` },
    { key: 'ledger_name', label: 'Ledger' },
    { key: 'narration', label: 'Narration', render: l => <span className="text-xs">{l.narration || '—'}</span> },
    { key: 'party_name', label: 'Vendor', render: l => l.party_name || '—' },
    { key: 'debit_paise', label: 'Amount', align: 'right', card: 'metric', render: l => <Money paise={l.debit_paise} />, export: l => gaFormatINR(l.debit_paise) },
    { key: 'drawn_paise', label: 'In the register', align: 'right', render: l => <Money paise={l.drawn_paise} blankNil />, export: l => gaFormatINR(l.drawn_paise) },
    { key: 'left_paise', label: 'Not yet registered', align: 'right', card: 'metric', render: l => <Money paise={l.left_paise} blankNil />, export: l => gaFormatINR(l.left_paise) },
    { key: '_register', label: '', sortable: false, render: l => (can('enter') && l.left_paise > 0 ? (
      <Button size="sm" variant="secondary" onClick={e => { e.stopPropagation(); onRegister({
        source_voucher_id: l.voucher_id, source_line_no: l.line_no, cost_paise: l.left_paise, purchase_date: l.voucher_date, vendor_ledger_id: l.party_ledger_id,
        category_id: l.category_id, dims: l.dims, label: `${l.number}, line ${l.line_no}: ${l.ledger_name} ${gaFormatINR(l.left_paise)}`,
      }); }}>Register</Button>
    ) : null) },
  ];
  return (
    <div>
      <div className="no-print mb-3 flex flex-wrap items-end gap-2">
        <Field label="From" className="w-40"><Input type="date" value={period.from} onChange={e => setPeriod(p => ({ ...p, from: e.target.value }))} /></Field>
        <Field label="To" className="w-40"><Input type="date" value={period.to} onChange={e => setPeriod(p => ({ ...p, to: e.target.value }))} /></Field>
        <Field label="Show" className="w-56">
          <Select value={show} onChange={e => setShow(e.target.value)} options={[{ value: 'open', label: 'Not yet in the register' }, { value: 'all', label: 'Every addition' }]} />
        </Field>
        {!ok && <p className="pb-2 text-sm font-medium text-red-600">Choose a period that ends after it starts.</p>}
      </div>
      <p className="mb-3 text-xs text-slate-500">
        The posted debits on the Fixed Assets ledgers (and every category's cost ledger), {ok ? gaSpanText(period.from, period.to) : 'in the period'}.
        One line can make several assets (ten computers on one bill), never more than the line.
      </p>
      <LoadNotice failed={failed} shown={Boolean(data)} what="the additions" onRetry={reload} />
      <DataTable rows={rows} columns={columns} getRowId={l => `${l.voucher_id}-${l.line_no}`} searchable
        empty={gaReportEmpty({ known: Boolean(data), failed, none: show === 'open' ? 'Every addition of the period is in the register.' : 'No posted addition in the period.',
          blocked: !ok && 'Choose a period that ends after it starts.' })}
        {...gaAssetExport(book, 'additions', { name: 'Fixed asset additions', subtitle: `${book.name} · ${ok ? gaSpanText(period.from, period.to) : ''}` })} />
    </div>
  );
}
