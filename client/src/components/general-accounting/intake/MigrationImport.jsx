// One import of the migration (design 2026-11-20 §8.8), in the five steps of its job (master design §8.1: one job per screen):
//
//   1 Map        every Tally voucher type to a General Accounting type (or Skip), every ledger to a ledger of the book (or "create under a
//                group"); for masters, every Tally group to make, to map onto one of the book's, or to leave out, the parents not found,
//                and the links of new party ledgers to the ERP's customers and vendors. Proposed from the book's saved mappings and
//                Tally's own words; saved (Ctrl+A) and remembered for the next import.
//   2 Check      every row as the server judged it (ready, error, duplicate, skipped, imported) with each problem in its own words; a row
//                opens in a drawer (its lines, its bills, how it will post) and can be left out; the error report as CSV (Ctrl+E)
//   3 Dry run    what a commit would bring in: counts and totals by type and by ledger, the ledgers and groups it would make, the openings
//   4 Commit     the masters made, or the vouchers posted in the committing Approver's name, a batch at a time with progress; a row that
//                cannot post is marked and the rest go on; a second commit posts nothing twice
//   5 Reconcile  voucher counts by type and each ledger's Dr and Cr, file against books, every difference listed; a Tally import's
//                documents line by line, its items as the item map takes them, and its orders' pending by line
//
// An import is of masters, vouchers, stock items or Sales Orders (plan 2026-11-27-ga-tally-items-orders Task 16): an orders import's rows
// are its orders (number, party, lines, Tally's pre-closures), an items import's its stock items, groups and units (their choices are made
// on Migration › Items); a Tally voucher says how it came in — through the bill form, or with its accounts only and why.
//
// Keys: 1 to 5 move between the steps (when the keyboard is not in a field), Ctrl+A accepts the step (save the mapping, commit),
// Ctrl+E the error report, Alt+D discards the import, Esc goes back to the list.
import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { api } from '../../../api.js';
import { Button, ConfirmDialog, DataTable, Field, KpiCard, KpiRow, PageHeader, SubTabs, Tabs, Textarea, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import LedgerPicker, { useBookLedgers } from '../LedgerPicker.jsx';
import { LoadNotice } from '../ReportParts.jsx';
import useReport from '../useReport.js';
import ActionRail from '../shell/ActionRail.jsx';
import Drawer from '../shell/Drawer.jsx';
import KeyBar from '../shell/KeyBar.jsx';
import { useGaCrumb } from '../shell/ModuleHeader.jsx';
import { useGaShell } from '../shell/context.js';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaTypeLabel } from '../../../lib/general-accounting/voucher.js';
import { gaMigrationErrorCsv } from './sheet.js';
import { gaDownload } from './MigrationStart.jsx';
import { LinkText, Money, RowStatus, dayText, gaScreenKeys, selectCls } from './parts.jsx';

const STEPS = Object.freeze([
  { key: 'map', label: '1 Map' }, { key: 'check', label: '2 Check' }, { key: 'dry', label: '3 Dry run' }, { key: 'commit', label: '4 Commit' }, { key: 'reconcile', label: '5 Reconcile' },
]);
const TYPES = Object.freeze(['journal', 'receipt', 'payment', 'contra', 'sales', 'purchase', 'credit_note', 'debit_note']);
const ROW_VIEWS = Object.freeze([
  { key: 'all', label: 'All' }, { key: 'ok', label: 'Ready' }, { key: 'error', label: 'Errors' }, { key: 'duplicate', label: 'Duplicates' },
  { key: 'skipped', label: 'Skipped' }, { key: 'imported', label: 'Imported' }, { key: 'warnings', label: 'With warnings' },
]);
const SOURCE_WORD = Object.freeze({ saved: 'remembered', name: "Tally's words", tally_name: 'its Tally name', parent: 'its parent type' });
const PURPOSE_WORD = Object.freeze({ masters: 'Masters', vouchers: 'Vouchers', items: 'Stock items', orders: 'Sales Orders' });
const ITEM_KIND = Object.freeze({ stock_item: 'Stock item', stock_group: 'Stock group', unit: 'Unit' });
// Why an entry came in with its accounts only (R13): the FORM_FALLBACK problem's reason, in words.
const FALLBACK_WORDS = Object.freeze({
  BILLS_DONT_FIT: "its bills aren't the form's one bill", CASH_PARTY: "its party isn't a party's ledger", NOTE_INVOICE_MISSING: "the invoice or bill it is against isn't in the books",
  NO_SUPPLIER_BILL_NO: "no supplier's bill number", TDS_TCS_LINE: 'a TDS or TCS line', ITEM_NO_LEDGER: 'an item line with no ledger',
  TAX_DIFFERS: "its GST is more than ₹1 from the form's", ACCOUNTS_DIFFER: "the form's accounts aren't Tally's", SPLIT_HEAD_MANY: 'one GST head on two ledgers',
  FORM_REFUSED: 'the bill form refused it',
});
// How a Tally voucher came in, in words, or null (a receipt, a journal, a row not committed).
function cameIn(r) {
  if (r.came_as === 'form') return 'Through the form';
  if (r.came_as !== 'voucher') return null;
  const why = r.problems.find(p => p.code === 'FORM_FALLBACK')?.reason;
  return `Accounts only: ${FALLBACK_WORDS[why] ?? why ?? 'see its problems'}`;
}
const qtyOf = (e3, unit) => (e3 == null ? '—' : `${(e3 / 1000).toLocaleString('en-IN', { maximumFractionDigits: 3 })}${unit ? ` ${unit}` : ''}`);

// An orders row's lines as the drawer draws them: each with its quantity, rate, due date and Tally's pre-closure.
function OrderLines({ lines }) {
  return (
    <table className="w-full">
      <thead><tr className="text-left text-[11px] uppercase tracking-wide text-[#86868B]"><th className="py-1">Item</th><th className="py-1 pl-3 text-right">Qty</th>
        <th className="py-1 pl-3 text-right">Rate</th><th className="py-1 pl-3">Due</th><th className="py-1 pl-3">Closed in Tally</th></tr></thead>
      <tbody>{lines.map((l, i) => (
        <tr key={i} className="border-t border-[#1D1D1F]/[0.05] align-top">
          <td className="py-1">{l.item_name || <i>no stock item</i>}{l.descriptions?.length ? <div className="text-[11px] text-[#86868B]">{l.descriptions.join(' · ')}</div> : null}</td>
          <td className="py-1 pl-3 text-right tabular-nums whitespace-nowrap">{qtyOf(l.qty_e3, l.unit)}</td>
          <td className="py-1 pl-3 text-right tabular-nums">{l.rate ?? '—'}</td>
          <td className="py-1 pl-3 whitespace-nowrap">{l.due_date ?? '—'}</td>
          <td className="py-1 pl-3 text-xs">{l.preclosure ? `${qtyOf(l.preclosure.qty_e3, l.unit)}${l.preclosure.date ? ` on ${l.preclosure.date}` : ''}${l.preclosure.reason ? `: ${l.preclosure.reason}` : ''}` : '—'}</td>
        </tr>
      ))}</tbody>
    </table>
  );
}
const firstProblem = r => r.problems.find(p => p.level === 'error') ?? r.problems.find(p => p.level === 'warning') ?? r.problems[0] ?? null;

function MapVouchers({ view, book, can, edits, setEdits, groups }) {
  const ledgers = useBookLedgers(book.id);
  const [filter, setFilter] = useState('');
  const groupOptions = groups ?? [];
  const typeOf = t => (Object.prototype.hasOwnProperty.call(edits.voucher_types, t.key) ? edits.voucher_types[t.key] : t.chosen);
  const ledgerOf = l => (Object.prototype.hasOwnProperty.call(edits.ledgers, l.key) ? edits.ledgers[l.key] : l.chosen);
  const words = filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shownLedgers = view.mapping.ledgers.filter(l => words.every(w => l.name.toLowerCase().includes(w)));
  const editType = (key, value) => setEdits(e => ({ ...e, voucher_types: { ...e.voucher_types, [key]: value || null } }));
  const editLedger = (key, value) => setEdits(e => ({ ...e, ledgers: { ...e.ledgers, [key]: value } }));
  return (
    <div className="space-y-4">
      <section className="ci-form-panel">
        <div className="ci-form-panel-title"><span>Voucher types</span><span className="text-[11px] text-[#86868B]">{view.mapping.voucher_types.length} in the file</span></div>
        <table className="w-full text-sm">
          <thead><tr className="text-left text-[11px] uppercase tracking-wide text-[#86868B]"><th className="py-1">Tally type</th><th className="py-1 text-right">Vouchers</th><th className="py-1 pl-3">In General Accounting</th><th className="py-1 pl-3">Proposed from</th></tr></thead>
          <tbody>
            {view.mapping.voucher_types.map(t => (
              <tr key={t.key} className="border-t border-[#1D1D1F]/[0.05]">
                <td className="py-1.5 font-semibold">{t.name || '(none)'}</td>
                <td className="py-1.5 text-right tabular-nums">{t.count}</td>
                <td className="py-1.5 pl-3">
                  <select className={`${selectCls} h-9`} value={typeOf(t) ?? ''} onChange={e => editType(t.key, e.target.value)} disabled={!can('import')} aria-label={`${t.name} maps to`}>
                    <option value="">— choose —</option>
                    {TYPES.map(k => <option key={k} value={k}>{gaTypeLabel(k)}</option>)}
                    <option value="skip">Skip (leave out)</option>
                  </select>
                </td>
                <td className="py-1.5 pl-3 text-xs text-[#6E6E73]">{t.proposal ? SOURCE_WORD[t.proposal.source] ?? t.proposal.source : 'nothing: choose'}{t.proposal?.why ? ` — ${t.proposal.why}` : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section className="ci-form-panel">
        <div className="ci-form-panel-title"><span>Ledgers</span>
          <input value={filter} onChange={e => setFilter(e.target.value)} placeholder="Type to filter…" className="h-8 w-48 rounded-full border border-[#1D1D1F]/[0.1] bg-white/80 px-3 text-xs outline-none focus:border-[#0A84FF]" /></div>
        <table className="w-full text-sm">
          <thead><tr className="text-left text-[11px] uppercase tracking-wide text-[#86868B]"><th className="py-1">Tally ledger</th><th className="py-1 text-right">Lines</th><th className="py-1 pl-3">Is, in the books</th><th className="py-1 pl-3">From</th></tr></thead>
          <tbody>
            {shownLedgers.map(l => {
              const chosen = ledgerOf(l);
              const creating = chosen?.action === 'create';
              return (
                <tr key={l.key} className="border-t border-[#1D1D1F]/[0.05] align-top">
                  <td className="py-1.5 font-semibold">{l.name}</td>
                  <td className="py-1.5 text-right tabular-nums">{l.count}</td>
                  <td className="py-1.5 pl-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <select className={`${selectCls} h-9 w-auto`} value={creating ? 'create' : 'match'} disabled={!can('import')} aria-label="Match or create"
                        onChange={e => editLedger(l.key, e.target.value === 'create' ? { action: 'create', group_id: chosen?.group_id ?? null } : (l.proposal ? { action: 'match', ledger_id: l.proposal.ledger_id } : null))}>
                        <option value="match">An existing ledger</option><option value="create">Create it under…</option>
                      </select>
                      <div className="min-w-[16rem] flex-1">
                        {creating ? (
                          <select className={`${selectCls} h-9`} value={chosen.group_id ?? ''} onChange={e => editLedger(l.key, { action: 'create', group_id: Number(e.target.value) || null })} aria-label="The group to create it under">
                            <option value="">— the group —</option>
                            {groupOptions.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
                          </select>
                        ) : (
                          <LedgerPicker bookId={book.id} ledgers={ledgers.ledgers} value={chosen?.ledger_id ?? null} disabled={!can('import')}
                            onChange={v => editLedger(l.key, v ? { action: 'match', ledger_id: v } : null)} canCreate={can('ledger')} onCreated={() => ledgers.reload()} />
                        )}
                      </div>
                    </div>
                  </td>
                  <td className="py-1.5 pl-3 text-xs text-[#6E6E73]">{l.proposal ? SOURCE_WORD[l.proposal.source] ?? l.proposal.source : 'not found'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
    </div>
  );
}

function MapMasters({ view, can, edits, setEdits, groups }) {
  const groupChoice = g => (Object.prototype.hasOwnProperty.call(edits.groups, g.key) ? edits.groups[g.key] : g.chosen);
  const set = (part, key, value) => setEdits(e => ({ ...e, [part]: { ...e[part], [key]: value } }));
  return (
    <div className="space-y-4">
      {view.mapping.groups.length > 0 && (
        <section className="ci-form-panel">
          <div className="ci-form-panel-title"><span>Groups in the file</span></div>
          <table className="w-full text-sm">
            <tbody>
              {view.mapping.groups.map(g => {
                const c = groupChoice(g);
                const value = c?.action === 'match' ? `match:${c.group_id}` : c?.action ?? 'create';
                return (
                  <tr key={g.key} className="border-t border-[#1D1D1F]/[0.05]">
                    <td className="py-1.5 font-semibold">{g.name}<div className="text-[11px] font-normal text-[#86868B]">under {g.parent || '(primary)'}</div></td>
                    <td className="py-1.5 pl-3">
                      <select className={`${selectCls} h-9`} value={value} disabled={!can('import')} onChange={e => {
                        const v = e.target.value;
                        set('groups', g.key, v === 'create' ? { action: 'create' } : v === 'skip' ? { action: 'skip' } : { action: 'match', group_id: Number(v.slice(6)) });
                      }}>
                        <option value="create">Create it under {g.parent || '…'}</option>
                        <option value="skip">Leave it out</option>
                        {(groups ?? []).map(x => <option key={x.id} value={`match:${x.id}`}>It is the book's {x.name}</option>)}
                      </select>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
      )}
      {view.mapping.parents.some(p => !p.resolved) && (
        <section className="ci-form-panel">
          <div className="ci-form-panel-title"><span>Groups the file names that the books do not have</span></div>
          <table className="w-full text-sm">
            <tbody>
              {view.mapping.parents.filter(p => !p.resolved).map(p => (
                <tr key={p.key} className="border-t border-[#1D1D1F]/[0.05]">
                  <td className="py-1.5 font-semibold">{p.name}<div className="text-[11px] font-normal text-[#86868B]">{p.count} under it</div></td>
                  <td className="py-1.5 pl-3">
                    <select className={`${selectCls} h-9`} value={edits.groups[p.key]?.group_id ?? ''} disabled={!can('import')}
                      onChange={e => set('groups', p.key, e.target.value ? { action: 'match', group_id: Number(e.target.value) } : null)}>
                      <option value="">— it is the book's… —</option>
                      {(groups ?? []).map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      {view.mapping.parties.length > 0 && (
        <section className="ci-form-panel">
          <div className="ci-form-panel-title"><span>New party ledgers and the ERP's customers and vendors</span></div>
          <table className="w-full text-sm">
            <tbody>
              {view.mapping.parties.map(p => {
                const picked = Object.prototype.hasOwnProperty.call(edits.parties, p.key) ? edits.parties[p.key] : p.chosen;
                const linked = picked && picked.party_type !== 'none';
                return (
                  <tr key={p.key} className="border-t border-[#1D1D1F]/[0.05]">
                    <td className="py-1.5 font-semibold">{p.name}</td>
                    <td className="py-1.5 pl-3">
                      <select className={`${selectCls} h-9`} value={linked ? 'link' : 'none'} disabled={!can('import') || !p.proposal}
                        onChange={e => set('parties', p.key, e.target.value === 'link' ? p.proposal : { party_type: 'none' })}>
                        <option value="none">Not linked to an ERP party</option>
                        {p.proposal && <option value="link">Linked to {p.proposal.party_type} {p.proposal.party_name ?? `#${p.proposal.party_id}`}</option>}
                      </select>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
      )}
      {view.mapping.voucher_types.length > 0 && (
        <section className="ci-form-panel text-sm">
          <div className="ci-form-panel-title"><span>Voucher types in the file</span></div>
          <p className="mb-2 text-xs text-[#6E6E73]">Remembered for the Day Book imports once the masters are committed.</p>
          {view.mapping.voucher_types.map(t => <p key={t.name}>{t.name} <span className="text-[#86868B]">(under {t.parent || '—'})</span> → {t.proposal ? (t.proposal.type === 'skip' ? 'Skip' : gaTypeLabel(t.proposal.type)) : 'to be mapped'}</p>)}
        </section>
      )}
      {!view.mapping.groups.length && !view.mapping.parties.length && !view.mapping.parents.some(p => !p.resolved) && (
        <p className="text-sm text-[#6E6E73]">Nothing to map: every group a ledger sits under is the book's, and no new party ledger has an ERP party to link to.</p>
      )}
    </div>
  );
}

function RowDrawer({ importId, row, onClose, can, onSkip }) {
  const detail = useReport(row ? `/general-accounting/migration/imports/${importId}/rows/${row.id}` : null);
  const d = detail.data;
  return (
    <Drawer open={Boolean(row)} onClose={onClose} width="lg"
      title={row ? (row.kind === 'voucher' ? `${row.tally_type || 'Voucher'} ${row.voucher_number || ''}` : row.kind === 'order' ? `Order ${row.order_no}` : row.name) : ''}
      subtitle={row ? `Row ${row.row_no}${row.sheet_rows ? ` · sheet rows ${row.sheet_rows[0]}–${row.sheet_rows[1]}` : ''}${row.voucher_date ? ` · ${row.voucher_date}` : ''}` : ''}
      footer={row && can('import') && row.status !== 'imported' ? (
        <Button variant="secondary" onClick={() => onSkip(row, row.status === 'skipped' ? 'include' : 'skip')}>{row.status === 'skipped' ? 'Put it back' : 'Leave it out'}</Button>
      ) : null}>
      {row && (
        <div className="space-y-4 text-sm">
          <div className="flex items-center gap-2"><RowStatus status={row.status} />{row.voucher && <span className="text-[#6E6E73]">in the books as {row.voucher.number ?? `#${row.voucher.id}`}</span>}
            {cameIn(row) && <span className="text-[#6E6E73]">· {cameIn(row)}</span>}</div>
          {row.problems.length > 0 && (
            <ul className="space-y-1">{row.problems.map((p, i) => (
              <li key={i} className={p.level === 'error' ? 'text-red-600' : p.level === 'warning' ? 'text-amber-700' : 'text-[#6E6E73]'}>{p.message}</li>
            ))}</ul>
          )}
          {!d && <p className="text-[#86868B]">Loading…</p>}
          {d?.row?.lines && row.kind === 'order' && (
            <section>
              <h4 className="mb-1 text-[11px] font-bold uppercase tracking-wide text-[#86868B]">{row.party_name} · {d.row.entries.length} {d.row.entries.length === 1 ? 'entry' : 'entries'} in Tally</h4>
              <OrderLines lines={d.row.lines} />
            </section>
          )}
          {d?.row?.lines && row.kind !== 'order' && (
            <section>
              <h4 className="mb-1 text-[11px] font-bold uppercase tracking-wide text-[#86868B]">As in the file</h4>
              <table className="w-full">
                <tbody>{d.row.lines.map((l, i) => (
                  <tr key={i} className="border-t border-[#1D1D1F]/[0.05] align-top">
                    <td className="py-1">{l.ledger_name}{(l.bills ?? []).map((b, j) => <div key={j} className="text-[11px] text-[#86868B]">{b.type ? { new_ref: 'New Ref', agst_ref: 'Agst Ref', advance: 'Advance', on_account: 'On Account' }[b.type] : '?'} {b.name} <Money paise={b.amount_paise} /></div>)}</td>
                    <td className="py-1 text-right">{l.debit_paise ? <Money paise={l.debit_paise} /> : ''}</td>
                    <td className="py-1 text-right">{l.credit_paise ? <Money paise={l.credit_paise} /> : ''}</td>
                  </tr>
                ))}</tbody>
              </table>
            </section>
          )}
          {d?.plan && (
            <section>
              <h4 className="mb-1 text-[11px] font-bold uppercase tracking-wide text-[#86868B]">As it will post — {gaTypeLabel(d.plan.voucher_type)}, reference {d.plan.reference || '—'}</h4>
              <table className="w-full">
                <tbody>{d.plan.lines.map((l, i) => (
                  <tr key={i} className="border-t border-[#1D1D1F]/[0.05]">
                    <td className="py-1">{l.ledger_name ?? <i>a new ledger</i>}{l.bill_ref && <span className="ml-1 text-[11px] text-[#86868B]">bill {l.bill_ref}</span>}</td>
                    <td className="py-1 text-right">{l.debit_paise ? <Money paise={l.debit_paise} /> : ''}</td>
                    <td className="py-1 text-right">{l.credit_paise ? <Money paise={l.credit_paise} /> : ''}</td>
                  </tr>
                ))}</tbody>
              </table>
              {d.plan.picks.length > 0 && <p className="mt-1 text-xs text-[#6E6E73]">Settles: {d.plan.picks.map(p => `${p.ref} (${(p.amount_paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })})`).join(', ')}, found among the open bills when it is committed.</p>}
            </section>
          )}
          {d?.row?.details && ITEM_KIND[row.kind] && (
            <section className="space-y-0.5 text-xs text-[#6E6E73]">
              {row.parent_name ? <p>Under {row.parent_name}{d.row.details.category ? ` · category ${d.row.details.category}` : ''}</p> : null}
              {d.row.details.base_unit ? <p>Unit {d.row.details.base_unit}</p> : null}
              {d.row.details.uqc ? <p>UQC {d.row.details.uqc}</p> : null}
              {d.row.details.hsn ? <p>HSN {d.row.details.hsn}{typeof d.row.details.gst_rate === 'number' ? ` · GST ${d.row.details.gst_rate}%` : ''}</p> : null}
              {d.row.details.aliases?.length ? <p>Also called {d.row.details.aliases.join(', ')}</p> : null}
              {d.row.details.description ? <p>{d.row.details.description}</p> : null}
              {row.kind === 'stock_item' && (
                <p>{row.used ? `On ${row.used} ${row.used === 1 ? 'line' : 'lines'} of the file. ` : 'On no line of the file. '}Its choice is on Migration › Items.</p>
              )}
            </section>
          )}
          {d?.row?.details && !ITEM_KIND[row.kind] && (
            <section className="text-xs text-[#6E6E73]">
              {d.row.details.opening_paise ? <p>Opening balance <Money paise={d.row.details.opening_paise} drcr /></p> : null}
              {d.row.details.state_name ? <p>State {d.row.details.state_name}</p> : null}
              {d.row.details.gst_registration_type ? <p>GST registration {d.row.details.gst_registration_type}</p> : null}
            </section>
          )}
        </div>
      )}
    </Drawer>
  );
}

export default function MigrationImport({ book, can, id, onBack }) {
  const toast = useToast();
  const shell = useGaShell();
  const read = useReport(`/general-accounting/migration/imports/${id}`);
  const groupsRead = useReport(`/general-accounting/books/${book.id}/groups`);
  const view = read.data;
  const imp = view?.import ?? null;
  const purpose = imp?.purpose ?? null;
  const vouchers = purpose === 'vouchers';
  const orders = purpose === 'orders';
  const items = purpose === 'items';
  useGaCrumb(imp ? (imp.file_names?.[0] ?? `Import ${imp.id}`) : 'Import');
  const [step, setStep] = useState(null);
  const [rowView, setRowView] = useState('all');
  const [opened, setOpened] = useState(null);
  const [edits, setEdits] = useState({ voucher_types: {}, ledgers: {}, groups: {}, parties: {} });
  const [committing, setCommitting] = useState(null);
  const [discarding, setDiscarding] = useState(false);
  const [reason, setReason] = useState('');
  const [openings, setOpenings] = useState(false);
  useEffect(() => {
    if (!view || step) return;
    const c = view.counts;
    // an orders or items import maps nothing of its own: its errors are fixed on Migration › Items or in the masters
    setStep(imp.status === 'used' ? 'reconcile' : c.error > 0 ? (imp.purpose === 'orders' || imp.purpose === 'items' ? 'check' : 'map') : c.ok > 0 ? 'dry' : 'check');
  }, [view]); // eslint-disable-line react-hooks/exhaustive-deps
  const dirty = Object.values(edits).some(part => Object.keys(part).length > 0);
  const live = imp && imp.status === 'draft';

  const saveMapping = async () => {
    if (!dirty) return;
    try {
      await api.put(`/general-accounting/migration/imports/${id}/mapping`, edits);
      setEdits({ voucher_types: {}, ledgers: {}, groups: {}, parties: {} });
      toast.success('Mapping saved and every row checked again');
      read.reload();
    } catch { /* said */ }
  };
  const skipRow = async (row, how) => {
    try {
      await api.put(`/general-accounting/migration/imports/${id}/mapping`, { rows: { [row.id]: how } });
      setOpened(null);
      read.reload();
    } catch { /* said */ }
  };
  const check = async () => { try { await api.post(`/general-accounting/migration/imports/${id}/check`, {}); toast.success('Checked again'); read.reload(); } catch { /* said */ } };
  const commit = async () => {
    if (!live || committing) return;
    setCommitting({ committed: 0, failed: 0, remaining: view.counts.ok });
    let total = { committed: 0, failed: 0 };
    try {
      for (let i = 0; i < 500; i += 1) {
        const r = await api.post(`/general-accounting/migration/imports/${id}/commit`, {});
        total = { committed: total.committed + r.committed, failed: total.failed + r.failed };
        setCommitting({ ...total, remaining: r.remaining });
        if (!r.remaining || (r.committed + r.failed) === 0) break;
      }
      toast.success(`${total.committed} ${vouchers ? 'posted' : items ? 'read in' : 'made'}${total.failed ? `, ${total.failed} could not be` : ''}`);
      setStep('reconcile');
    } catch { /* said */ } finally {
      setCommitting(null);
      read.reload();
    }
  };
  const discard = async () => {
    try { await api.post(`/general-accounting/migration/imports/${id}/discard`, { reason }); setDiscarding(false); read.reload(); } catch { /* said */ }
  };
  const sendOpenings = async () => {
    try {
      const r = await api.post(`/general-accounting/migration/imports/${id}/openings`, {});
      setOpenings(false);
      toast.success('Sent: tie them out and build the Opening voucher in Setup › Opening Balances');
      read.reload();
      shell.open('setup/opening-balances');
      return r;
    } catch { return null; }
  };
  const errorReport = () => {
    if (!view) return;
    gaDownload(new Blob([gaMigrationErrorCsv(view.rows)], { type: 'text/csv;charset=utf-8' }), `${(imp.file_names?.[0] ?? `import-${imp.id}`).replace(/[^\w.-]+/g, '_')}-error-report.csv`);
  };
  const mayCommit = vouchers ? can('import') && can('approve') : orders || items ? can('import') : can('import') && (!view?.needs?.admin || can('admin'));
  const keys = [
    ...STEPS.map((s, i) => ({ key: String(i + 1), label: s.label.slice(2), run: () => setStep(s.key), rail: true, group: 'Steps' })),
    { key: 'Ctrl+A', label: step === 'commit' ? 'Commit' : 'Save mapping', inInputs: true, bar: true,
      run: () => (step === 'commit' ? commit() : saveMapping()), when: () => (step === 'commit' ? live && mayCommit && (view?.counts.ok ?? 0) > 0 && !committing : dirty && live) },
    { key: 'Ctrl+E', label: 'Error report', run: errorReport, bar: true, rail: true },
    { key: 'Alt+D', label: 'Discard', run: () => setDiscarding(true), rail: true, when: () => Boolean(live && can('import')) },
    { key: 'Esc', label: 'Back', run: onBack, bar: true },
  ];
  useGaHotkeys(gaScreenKeys(keys), { scope: 'Migration import' });

  const shownRows = useMemo(() => (view?.rows ?? []).filter(r => (rowView === 'all' ? true : rowView === 'warnings' ? r.problems.some(p => p.level === 'warning') : r.status === rowView)), [view, rowView]);
  const problemCell = r => {
    const p = firstProblem(r);
    return p ? <span className={`text-xs ${p.level === 'error' ? 'text-red-600' : p.level === 'warning' ? 'text-amber-700' : 'text-[#6E6E73]'}`}>{p.message}{r.problems.length > 1 ? ` (+${r.problems.length - 1})` : ''}</span> : null;
  };
  const rowColumns = useMemo(() => (orders ? [
    { key: 'row_no', label: 'Row', align: 'right', render: r => <span className="tabular-nums">{r.row_no}</span> },
    { key: 'order_no', label: 'Order', card: 'title', render: r => <LinkText onClick={() => setOpened(r)}>{r.order_no}</LinkText> },
    { key: 'party_name', label: 'Party', card: 'subtitle', render: r => r.party_name || '—' },
    { key: 'order_date', label: 'Date', render: r => <span className="whitespace-nowrap">{r.order_date}</span> },
    { key: 'due_date', label: 'Due', render: r => <span className="whitespace-nowrap">{r.due_date ?? '—'}</span> },
    { key: 'lines', label: 'Lines', align: 'right', render: r => <span className="tabular-nums">{r.lines}</span> },
    { key: 'preclosures', label: 'Closed in Tally', align: 'right', render: r => <span className="tabular-nums">{r.preclosures ? `${r.preclosures} ${r.preclosures === 1 ? 'line' : 'lines'}` : '—'}</span> },
    { key: 'status', label: 'Status', card: 'status', render: r => <RowStatus status={r.status} /> },
    { key: 'problem', label: 'What it says', sortable: false, export: r => firstProblem(r)?.message ?? '', render: problemCell },
    { key: 'order', label: 'In the books', sortable: false, render: r => (r.order_id ? <LinkText onClick={() => shell.open(`sales-orders/${r.order_id}`)}>{r.order_no}</LinkText> : '—') },
  ] : items ? [
    { key: 'row_no', label: 'Row', align: 'right', render: r => <span className="tabular-nums">{r.row_no}</span> },
    { key: 'kind', label: 'Kind', render: r => ITEM_KIND[r.kind] ?? r.kind },
    { key: 'name', label: 'Name', card: 'title', render: r => <LinkText onClick={() => setOpened(r)}>{r.name || '(no name)'}</LinkText> },
    { key: 'parent_name', label: 'Under', render: r => r.parent_name || '—' },
    { key: 'used', label: 'Lines in the file', align: 'right', render: r => (r.kind === 'stock_item' ? <span className="tabular-nums">{r.used}</span> : '—') },
    { key: 'status', label: 'Status', card: 'status', render: r => <RowStatus status={r.status} /> },
    { key: 'problem', label: 'What it says', sortable: false, export: r => firstProblem(r)?.message ?? '', render: problemCell },
  ] : vouchers ? [
    { key: 'row_no', label: 'Row', align: 'right', render: r => <span className="tabular-nums">{r.row_no}</span> },
    { key: 'voucher_date', label: 'Date', render: r => <span className="whitespace-nowrap">{r.voucher_date ?? r.date_text ?? '—'}</span> },
    { key: 'tally_type', label: 'Type', render: r => <span>{r.tally_type}{r.voucher_type && r.voucher_type !== 'skip' ? <span className="text-[11px] text-[#86868B]"> → {gaTypeLabel(r.voucher_type)}</span> : ''}</span> },
    { key: 'voucher_number', label: 'Number', card: 'title', render: r => <LinkText onClick={() => setOpened(r)}>{r.voucher_number || '(no number)'}</LinkText> },
    { key: 'party_name', label: 'Party', card: 'subtitle', render: r => r.party_name || '—' },
    { key: 'total_paise', label: 'Amount', align: 'right', render: r => <Money paise={r.total_paise} className="font-semibold" /> },
    { key: 'status', label: 'Status', card: 'status', render: r => <RowStatus status={r.status} /> },
    { key: 'problem', label: 'What it says', sortable: false, export: r => firstProblem(r)?.message ?? '', render: r => {
      const p = firstProblem(r);
      return p ? <span className={`text-xs ${p.level === 'error' ? 'text-red-600' : p.level === 'warning' ? 'text-amber-700' : 'text-[#6E6E73]'}`}>{p.message}{r.problems.length > 1 ? ` (+${r.problems.length - 1})` : ''}</span> : null;
    } },
    // The entry it became, and under it how it came in (came_as): through the bill form with its lines, or with its accounts only and why.
    // One column, not two, so the table still fits beside the step rail at 1280 wide.
    { key: 'voucher', label: 'In the books', sortable: false,
      export: r => [r.voucher ? (r.voucher.number ?? `#${r.voucher.id}`) : '', cameIn(r)].filter(Boolean).join(' · '), render: r => {
        if (!r.voucher) return '—';
        const how = cameIn(r);
        return (
          <span>
            <LinkText onClick={() => shell.open(`vouchers/${r.voucher.id}`)}>{r.voucher.number ?? `#${r.voucher.id}`}</LinkText>
            {how && <span className={`block text-[11px] ${r.came_as === 'voucher' ? 'text-amber-700' : 'text-[#19813A]'}`}>{how}</span>}
          </span>
        );
      } },
  ] : [
    { key: 'row_no', label: 'Row', align: 'right', render: r => <span className="tabular-nums">{r.row_no}</span> },
    { key: 'kind', label: 'Kind', render: r => (r.kind === 'group' ? 'Group' : 'Ledger') },
    { key: 'name', label: 'Name', card: 'title', render: r => <LinkText onClick={() => setOpened(r)}>{r.name}</LinkText> },
    { key: 'parent_name', label: 'Under', render: r => r.parent_name || '—' },
    { key: 'gstin', label: 'GSTIN', render: r => r.gstin || '—' },
    { key: 'opening_paise', label: 'Opening', align: 'right', render: r => (r.opening_paise ? <Money paise={r.opening_paise} drcr /> : '—') },
    { key: 'status', label: 'Status', card: 'status', render: r => <RowStatus status={r.status} /> },
    { key: 'problem', label: 'What it says', sortable: false, export: r => firstProblem(r)?.message ?? '', render: r => {
      const p = firstProblem(r);
      return p ? <span className={`text-xs ${p.level === 'error' ? 'text-red-600' : p.level === 'warning' ? 'text-amber-700' : 'text-[#6E6E73]'}`}>{p.message}</span> : null;
    } },
  ]), [vouchers, orders, items, shell]);

  if (!view) {
    return <div><LoadNotice failed={read.failed} shown={false} what="the import" onRetry={read.reload} />{!read.failed && <p className="py-12 text-center text-sm text-gray-400">Loading…</p>}</div>;
  }
  const c = view.counts;
  const dry = view.dry_run;
  const rec = view.reconciliation;
  const groups = groupsRead.data?.groups ?? [];
  return (
    <div>
      <PageHeader title={imp.file_names?.[0] ?? `Import ${imp.id}`}
        subtitle={`${PURPOSE_WORD[purpose] ?? 'Masters'} from ${imp.summary?.source === 'sheet' ? 'a spreadsheet' : 'Tally'}${imp.summary?.company ? ` · ${imp.summary.company}` : ''} · uploaded ${dayText(imp.uploaded_at)} by ${imp.uploaded_by ?? 'someone'}`}
        actions={<div className="flex gap-2">{live && can('import') && <Button variant="secondary" onClick={check}>Check again</Button>}<Button variant="secondary" onClick={onBack}>Back</Button></div>} />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_13rem]">
        <div className="min-w-0 space-y-4">
          {imp.status === 'discarded' && <p className="rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-600">This import was discarded: nothing more is committed from it. What it brought in stays in the books.</p>}
          <KpiRow cols={5}>
            <KpiCard compact label="Ready" value={c.ok} sub="will go in" onClick={() => { setStep('check'); setRowView('ok'); }} />
            <KpiCard compact label="Errors" value={c.error} sub="to fix or leave out" tone={c.error ? 'bad' : undefined} onClick={() => { setStep('check'); setRowView('error'); }} />
            <KpiCard compact label="Duplicates" value={c.duplicate} sub="already in the books" onClick={() => { setStep('check'); setRowView('duplicate'); }} />
            <KpiCard compact label="Skipped" value={c.skipped} sub="left out" onClick={() => { setStep('check'); setRowView('skipped'); }} />
            <KpiCard compact label="Imported" value={c.imported} sub={vouchers ? 'posted' : items ? 'read in' : 'made'} onClick={() => { setStep('check'); setRowView('imported'); }} />
          </KpiRow>
          <Tabs tabs={STEPS} active={step} onChange={setStep} />

          {step === 'map' && (orders || items) && (
            <section className="ci-form-panel text-sm">
              <p>{orders ? "An orders import maps nothing of its own: its parties are the masters' ledgers, and its lines' items are chosen on Migration › Items."
                : "An items import's choices — each stock item matched to the ERP's, added to it, or kept as ledger lines — are made on Migration › Items."}</p>
              <p className="mt-1"><LinkText onClick={() => shell.open('migration?view=items')}>Open Migration › Items</LinkText></p>
            </section>
          )}
          {step === 'map' && !orders && !items && (vouchers
            ? <MapVouchers view={view} book={book} can={can} edits={edits} setEdits={setEdits} groups={groups} />
            : <MapMasters view={view} can={can} edits={edits} setEdits={setEdits} groups={groups} />)}
          {step === 'map' && live && !orders && !items && (
            <div className="flex items-center gap-2"><Button onClick={saveMapping} disabled={!dirty || !can('import')}>Save the mapping (Ctrl+A)</Button>
              <span className="text-xs text-[#6E6E73]">Saved choices are remembered for this book's next imports.</span></div>
          )}

          {step === 'check' && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <SubTabs views={ROW_VIEWS.map(v => ({ ...v, count: v.key === 'all' ? c.total : v.key === 'warnings' ? c.warnings : c[v.key] }))} active={rowView} onChange={setRowView} />
                <Button size="sm" variant="secondary" onClick={errorReport}>Error report CSV (Ctrl+E)</Button>
              </div>
              {(imp.summary?.parse_problems ?? []).map(p => <p key={p} className="text-sm text-amber-700">{p}</p>)}
              <DataTable rows={shownRows} columns={rowColumns} getRowId={r => r.id} onRowClick={setOpened} keyboardSelect searchable
                exportName={`Import ${imp.id} rows`} empty="No rows here." dense />
            </div>
          )}

          {step === 'dry' && vouchers && (
            <div className="space-y-4">
              <KpiRow cols={4}>
                <KpiCard compact label="Vouchers to post" value={dry.vouchers} />
                <KpiCard compact label="Their total" value={<Money paise={dry.total_paise} />} />
                <KpiCard compact label="Ledgers to make" value={dry.ledgers_to_create.length} />
                <KpiCard compact label="With a GST row" value={dry.gst_rows} />
              </KpiRow>
              {dry.forms && (
                <section className="ci-form-panel text-sm">
                  <div className="ci-form-panel-title"><span>Through the bill form</span></div>
                  <p><b className="tabular-nums">{dry.forms.through_form}</b> {dry.forms.through_form === 1 ? 'entry comes' : 'entries come'} in through the bill form, with {dry.forms.through_form === 1 ? 'its' : 'their'} lines;
                    {' '}<b className="tabular-nums">{Object.values(dry.forms.fallback).reduce((n, k) => n + k, 0)}</b> with the accounts only.</p>
                  {Object.entries(dry.forms.fallback).map(([code, n]) => <p key={code} className="text-xs text-amber-700">{n} — {FALLBACK_WORDS[code] ?? code}</p>)}
                  <p className="mt-1 text-xs text-[#6E6E73]">At the commit each is checked again: its GST against Tally's, and its accounts against the plain voucher's. One that differs comes in with its accounts only, said on its row.</p>
                </section>
              )}
              {dry.notes.map(n => <p key={n} className="flex gap-1.5 text-sm text-amber-700"><AlertTriangle size={15} className="mt-0.5 shrink-0" />{n}</p>)}
              {dry.ledgers_to_create.length > 0 && <p className="text-sm">Made at commit: {dry.ledgers_to_create.map(l => `${l.name} (under ${l.group})`).join(', ')}.</p>}
              <DataTable rows={dry.by_type.map(t => ({ ...t, id: t.voucher_type }))} serialNumber={false} exportName={`Import ${imp.id} dry run by type`} columns={[
                { key: 'label', label: 'Type' }, { key: 'count', label: 'Vouchers', align: 'right' },
                { key: 'total_paise', label: 'Total', align: 'right', render: t => <Money paise={t.total_paise} /> },
              ]} />
              <DataTable rows={dry.by_ledger.map(l => ({ ...l, id: l.ledger_id ?? `new:${l.name}` }))} serialNumber={false} searchable exportName={`Import ${imp.id} dry run by ledger`} columns={[
                { key: 'name', label: 'Ledger', render: l => <span>{l.name}{l.to_create ? <span className="text-[11px] text-[#86868B]"> (to be made)</span> : ''}</span> },
                { key: 'debit_paise', label: 'Dr', align: 'right', render: l => <Money paise={l.debit_paise} /> },
                { key: 'credit_paise', label: 'Cr', align: 'right', render: l => <Money paise={l.credit_paise} /> },
              ]} />
            </div>
          )}
          {step === 'dry' && orders && (
            <KpiRow cols={3}>
              <KpiCard compact label="Orders" value={dry.orders} />
              <KpiCard compact label="Their lines" value={dry.lines} />
              <KpiCard compact label="To make" value={dry.to_make} sub="ready now" />
            </KpiRow>
          )}
          {step === 'dry' && items && (
            <KpiRow cols={4}>
              <KpiCard compact label="Stock items" value={dry.stock_items} sub={`${dry.used} used in the file`} />
              <KpiCard compact label="Stock groups" value={dry.stock_groups} />
              <KpiCard compact label="Units" value={dry.units} />
              <KpiCard compact label="Choices" value={<LinkText onClick={() => shell.open('migration?view=items')}>Migration › Items</LinkText>} />
            </KpiRow>
          )}
          {step === 'dry' && !vouchers && !orders && !items && (
            <div className="space-y-4">
              <KpiRow cols={3}>
                <KpiCard compact label="Groups to make" value={dry.groups_to_create.length} />
                <KpiCard compact label="Ledgers to make" value={dry.ledgers_to_create.length} />
                <KpiCard compact label="Openings" value={dry.openings.ledgers} sub={<>Dr <Money paise={dry.openings.dr_paise} /> · Cr <Money paise={dry.openings.cr_paise} /></>} />
              </KpiRow>
              {dry.groups_to_create.length > 0 && <p className="text-sm">Groups: {dry.groups_to_create.map(g => `${g.name} (under ${g.parent})`).join(', ')}.</p>}
              {dry.ledgers_to_create.length > 0 && <p className="text-sm">Ledgers: {dry.ledgers_to_create.map(l => l.name).join(', ')}.</p>}
              {dry.openings.ledgers > 0 && (
                <section className="ci-form-panel text-sm">
                  <p>The file carries opening balances for {dry.openings.ledgers} ledgers: Dr <Money paise={dry.openings.dr_paise} />, Cr <Money paise={dry.openings.cr_paise} />
                    {dry.openings.difference_paise ? <> — they differ by <Money paise={Math.abs(dry.openings.difference_paise)} /> (Tally's "Difference in opening balances")</> : null}.</p>
                  <p className="mt-1 text-xs text-[#6E6E73]">These are Tally's openings as at the start of its own books. The Opening voucher is built in Setup › Opening Balances, where they tie out.</p>
                  {can('import') && (imp.summary?.openings_import_id
                    ? <Button className="mt-3" size="sm" variant="secondary" onClick={() => shell.open('setup/opening-balances')}>Open Setup › Opening Balances</Button>
                    : <Button className="mt-3" size="sm" onClick={() => setOpenings(true)}>Send them to Opening Balances</Button>)}
                </section>
              )}
            </div>
          )}

          {step === 'commit' && (
            <section className="ci-form-panel space-y-3 text-sm">
              <p>{vouchers
                ? <>{c.ok} {c.ok === 1 ? 'voucher is' : 'vouchers are'} ready. Committing posts each one in your name, oldest first, through the normal checks (balance, months, approval rules — where a rule asks for an Approver it is marked self-approved), with its GUID so nothing posts twice. A sale, purchase or note comes in through the bill form with its lines when its accounts are Tally's, else with its accounts only.</>
                : orders ? <>{c.ok} {c.ok === 1 ? 'order is' : 'orders are'} ready. Committing makes each a sales order of the book, its lines the items Migration › Items gives, and closes the lines Tally closed.</>
                  : items ? <>{c.ok} {c.ok === 1 ? 'row is' : 'rows are'} ready. Committing reads them in: nothing is written to the ERP, and the item choices are Migration › Items'.</>
                    : <>{c.ok} {c.ok === 1 ? 'master is' : 'masters are'} ready. Committing makes the groups first, then the ledgers with their GSTIN, PAN and state.</>}</p>
              {!mayCommit && <p className="text-amber-700">{vouchers ? 'Committing vouchers needs an Approver of these books who may also import.' : 'Making groups needs a General Accounting Admin.'}</p>}
              {committing && (
                <div>
                  <div className="h-2 overflow-hidden rounded-full bg-[#1D1D1F]/[0.06]"><div className="h-full bg-[#0A84FF] transition-all"
                    style={{ width: `${Math.round((100 * (committing.committed + committing.failed)) / Math.max(1, committing.committed + committing.failed + committing.remaining))}%` }} /></div>
                  <p className="mt-1 text-xs text-[#6E6E73]">{committing.committed} done{committing.failed ? `, ${committing.failed} refused` : ''}, {committing.remaining} to go…</p>
                </div>
              )}
              <div className="flex gap-2">
                <Button onClick={commit} disabled={!live || !mayCommit || !c.ok || Boolean(committing)}>Commit {c.ok} (Ctrl+A)</Button>
                {live && can('import') && <Button variant="secondary" onClick={() => setDiscarding(true)}>Discard the import (Alt+D)</Button>}
              </div>
            </section>
          )}

          {step === 'reconcile' && (
            <div className="space-y-4">
              {!rec && !items && <p className="text-sm text-[#6E6E73]">Nothing is in the books from this import yet: commit it first.</p>}
              {items && (
                <section className="ci-form-panel text-sm">
                  <p>{c.imported ? `${c.imported} ${c.imported === 1 ? 'row' : 'rows'} read in.` : 'Nothing read in yet: commit it first.'} An items import puts nothing in the books: its stock items, groups and
                    units are read for Migration › Items, where each item is matched to the ERP's, added to it, or kept as ledger lines. An invoice's lines
                    come in with its voucher, and the vouchers import's reconciliation shows them by item.</p>
                  <p className="mt-1"><LinkText onClick={() => shell.open('migration?view=items')}>Open Migration › Items</LinkText></p>
                </section>
              )}
              {rec && vouchers && (
                <>
                  <p className={`flex gap-1.5 text-sm font-medium ${rec.ties ? 'text-[#19813A]' : 'text-amber-700'}`}>
                    {rec.ties ? <CheckCircle2 size={16} className="mt-0.5" /> : <AlertTriangle size={16} className="mt-0.5" />}
                    {rec.ties ? 'The file and the books agree: every type and every ledger.' : `${rec.differences.length} differences between the file and the books.`}</p>
                  {rec.differences.map(d => <p key={`${d.kind}-${d.label}`} className="text-sm text-[#1D1D1F]">{d.message}</p>)}
                  {rec.by_document && (
                    <section className="ci-form-panel text-sm">
                      <div className="ci-form-panel-title"><span>By document</span><span className="text-[11px] text-[#86868B]">{rec.by_document.same} of {rec.by_document.checked} with their lines as in Tally</span></div>
                      {rec.by_document.rows.length === 0 ? <p className="text-[#19813A]">Every sale, purchase and note has its item lines as in the file.</p> : (
                        <DataTable rows={rec.by_document.rows.map(r => ({ ...r, id: r.row_id }))} serialNumber={false} exportName={`Import ${imp.id} reconciliation by document`} columns={[
                          { key: 'number', label: 'Number', render: r => r.number || '—' },
                          { key: 'came_as', label: 'How it came in', render: r => (r.came_as === 'voucher' ? 'Accounts only' : r.came_as === 'form' ? 'Through the form' : '—') },
                          { key: 'file', label: 'File: lines · qty · value', align: 'right', render: r => <span className="tabular-nums">{r.file.lines} · {qtyOf(r.file.qty_e3)} · <Money paise={r.file.paise} /></span> },
                          { key: 'books', label: 'Books: lines · qty · value', align: 'right', render: r => <span className="tabular-nums">{r.books.lines} · {qtyOf(r.books.qty_e3)} · <Money paise={r.books.paise} /></span> },
                        ]} />
                      )}
                      <p className="mt-1 text-xs text-[#6E6E73]">An entry that came in with its accounts only has its money in the books, by ledger, but no lines.</p>
                    </section>
                  )}
                  {rec.by_item?.length > 0 && (
                    <section className="ci-form-panel text-sm">
                      <div className="ci-form-panel-title"><span>By item</span><span className="text-[11px] text-[#86868B]">as Migration › Items takes them now</span></div>
                      <DataTable rows={rec.by_item.map(i => ({ ...i, id: i.item }))} serialNumber={false} searchable exportName={`Import ${imp.id} reconciliation by item`} columns={[
                        { key: 'item', label: 'Tally item' },
                        { key: 'item_lines', label: 'As the ERP item', align: 'right' },
                        { key: 'flagged_lines', label: 'Flagged (no item yet)', align: 'right', render: i => <span className={i.flagged_lines ? 'font-semibold text-amber-700' : ''}>{i.flagged_lines}</span> },
                        { key: 'ledger_lines', label: 'Ledger lines', align: 'right' },
                      ]} />
                    </section>
                  )}
                  <DataTable rows={rec.by_type.map(t => ({ ...t, id: t.voucher_type ?? 'none' }))} serialNumber={false} exportName={`Import ${imp.id} reconciliation by type`} columns={[
                    { key: 'label', label: 'Type' }, { key: 'file_count', label: 'In the file', align: 'right' }, { key: 'books_count', label: 'In the books', align: 'right' },
                    { key: 'file_paise', label: 'File total', align: 'right', render: t => <Money paise={t.file_paise} /> },
                    { key: 'books_paise', label: 'Books total', align: 'right', render: t => <Money paise={t.books_paise} /> },
                    { key: 'difference_paise', label: 'Difference', align: 'right', render: t => <Money paise={t.difference_paise} className={t.difference_paise ? 'font-semibold text-red-600' : ''} /> },
                  ]} />
                  <DataTable rows={rec.per_ledger.map(l => ({ ...l, id: l.key }))} serialNumber={false} searchable exportName={`Import ${imp.id} reconciliation by ledger`} columns={[
                    { key: 'name', label: 'Ledger', render: l => (l.ledger_id ? <LinkText onClick={() => shell.open(`reports/ledger?ledger=${l.ledger_id}`)}>{l.name}</LinkText> : l.name) },
                    { key: 'file_dr_paise', label: 'File Dr', align: 'right', render: l => <Money paise={l.file_dr_paise} /> },
                    { key: 'file_cr_paise', label: 'File Cr', align: 'right', render: l => <Money paise={l.file_cr_paise} /> },
                    { key: 'books_dr_paise', label: 'Books Dr', align: 'right', render: l => <Money paise={l.books_dr_paise} /> },
                    { key: 'books_cr_paise', label: 'Books Cr', align: 'right', render: l => <Money paise={l.books_cr_paise} /> },
                    { key: 'difference_paise', label: 'Difference', align: 'right', render: l => <Money paise={l.difference_paise} drcr className={l.difference_paise ? 'font-semibold text-red-600' : ''} /> },
                  ]} />
                  {rec.per_ledger.some(l => / \(with /.test(l.name)) && (
                    <p className="text-xs text-[#6E6E73]">A GST ledger Tally kept as one, and the books keep as two (sales on it, purchases on its Input ledger), is one row: “CGST (with Input CGST)”.</p>
                  )}
                </>
              )}
              {rec && orders && (
                <section className="ci-form-panel text-sm">
                  <div className="ci-form-panel-title"><span>Pending by order line</span></div>
                  <p className={rec.ties ? 'font-medium text-[#19813A]' : 'font-medium text-amber-700'}>{rec.ties
                    ? 'Every order line has what Tally has: ordered, closed, billed and pending.'
                    : `${rec.lines.length} order ${rec.lines.length === 1 ? 'line differs' : 'lines differ'} from Tally.`}</p>
                  {rec.lines.length > 0 && (
                    <DataTable rows={rec.lines.map(l => ({ ...l, id: `${l.order_no}|${l.line_no}` }))} serialNumber={false} exportName={`Import ${imp.id} pending by order line`} columns={[
                      { key: 'order_no', label: 'Order' }, { key: 'line_no', label: 'Line', align: 'right' }, { key: 'item', label: 'Item' },
                      ...['ordered', 'closed', 'billed', 'pending'].map(k => ({ key: k, label: k[0].toUpperCase() + k.slice(1), align: 'right', sortable: false,
                        render: l => <span className={`tabular-nums ${l.file[k] !== l.books[k] ? 'font-semibold text-red-600' : ''}`}>{l.file[k]} / {l.books[k]}</span> })),
                    ]} />
                  )}
                  <p className="mt-1 text-xs text-[#6E6E73]">File / books. A sale that came in with its accounts only closed its order lines short by what it billed: that is counted as closed on both sides. An own invoice since is the book's own business, and not counted here.</p>
                </section>
              )}
              {rec && !vouchers && !orders && (
                <section className="ci-form-panel text-sm">
                  <p className={rec.ties ? 'font-medium text-[#19813A]' : 'font-medium text-amber-700'}>{rec.ties ? 'Every group and ledger of the file is in the books.' : `${rec.missing.length} of the file's masters are not in the books.`}</p>
                  <p className="mt-1">Groups: {rec.groups.books} of {rec.groups.file} · Ledgers: {rec.ledgers.books} of {rec.ledgers.file}</p>
                  {rec.missing.length > 0 && <ul className="mt-2 list-disc pl-5">{rec.missing.map(m => <li key={`${m.kind}-${m.name}`}>{m.kind} {m.name} ({m.status})</li>)}</ul>}
                </section>
              )}
            </div>
          )}
          <KeyBar bindings={keys} />
        </div>
        <ActionRail bindings={keys} title="Import" />
      </div>
      <RowDrawer importId={id} row={opened} onClose={() => setOpened(null)} can={can} onSkip={skipRow} />
      <Modal open={discarding} onClose={() => setDiscarding(false)} title="Discard this import" footer={(
        <div className="flex justify-end gap-2"><Button variant="secondary" onClick={() => setDiscarding(false)}>Cancel</Button><Button variant="danger" onClick={discard}>Discard</Button></div>
      )}>
        <p className="mb-3 text-sm text-[#6E6E73]">Nothing more is committed from it. What it has brought in stays in the books: reverse a voucher from Vouchers if it should not be there.</p>
        <Field label="Why (it stays in the log)"><Textarea value={reason} onChange={e => setReason(e.target.value)} /></Field>
      </Modal>
      <ConfirmDialog open={openings} onClose={() => setOpenings(false)} title="Send the openings to Opening Balances?"
        message={`Send them only if they are as at ${imp.as_at}, the day before the books begin — that is, if Tally's books begin on the same day as these. Otherwise import Tally's trial balance as at that day in Setup › Opening Balances instead.`}
        confirmLabel="Send them" onConfirm={sendOpenings} />
    </div>
  );
}
