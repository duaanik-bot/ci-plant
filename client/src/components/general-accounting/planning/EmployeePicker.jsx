// EmployeePicker: the HR person an employee sub-ledger stands for (design 2026-11-20 §6.1: party_type 'employee', party_id an hr.people
// id). The people come from GET /general-accounting/books/:id/employees, which answers only a login that HR & Payroll itself lets in, and
// never lists anyone HR hides from that login; nothing of anyone's pay or bank is sent. A login without HR access is told so here.
//
//   <EmployeePicker bookId={book.id} value={form.party_id} onChange={id => …} />
import { useEffect, useMemo, useState } from 'react';
import { api } from '../../../api.js';
import { Select } from '../../ui.jsx';

export default function EmployeePicker({ bookId, value, onChange }) {
  const [state, setState] = useState({ people: null, refused: false, failed: false });
  useEffect(() => {
    let live = true;
    api.get(`/general-accounting/books/${bookId}/employees`)
      .then(answer => { if (live) setState({ people: answer.people, refused: false, failed: false }); })
      .catch(e => { if (live) setState({ people: [], refused: e?.status === 403, failed: e?.status !== 403 }); });
    return () => { live = false; };
  }, [bookId]);
  const options = useMemo(() => {
    const list = (state.people ?? []).map(p => ({ value: p.id, label: p.name, hint: p.code, search: [p.name, p.code].join(' ') }));
    if (value !== '' && value != null && !list.some(o => o.value === Number(value))) list.push({ value: Number(value), label: `Employee #${value}`, hint: '', search: '' });
    return list;
  }, [state.people, value]);
  if (state.refused) {
    return <p className="text-xs text-amber-700">Linking a ledger to an employee needs HR &amp; Payroll access. Ask the MD.</p>;
  }
  return (
    <div className="min-w-[14rem] flex-1">
      <Select options={options} value={value ?? ''} disabled={state.people == null}
        placeholder={state.people == null ? 'Loading employees…' : state.failed ? "The employees didn't load" : 'Choose an employee…'}
        renderOption={item => (
          <span className="flex min-w-0 items-baseline justify-between gap-3">
            <span className="min-w-0 truncate font-medium">{item.label}</span>
            <span className="shrink-0 text-[11px] font-normal text-slate-400">{item.hint}</span>
          </span>
        )}
        onChange={e => onChange?.(e.target.value === '' ? '' : Number(e.target.value))} />
    </div>
  );
}
