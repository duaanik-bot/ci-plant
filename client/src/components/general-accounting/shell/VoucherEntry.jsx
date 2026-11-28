// VoucherEntry: /general-accounting/vouchers/new/:type (S9, master design §6) — the one door to a new voucher, for F4–F9, Alt+F5 and
// Alt+F6, the Gateway's Vouchers list and Go To. What draws each type:
//
//   journal, contra                                   S1's VoucherForm (components/general-accounting/VoucherForm.jsx), in its dialog
//   receipt, payment, sales, purchase,                S2's forms, components/general-accounting/arap/{Receipt,Payment,SalesInvoice,
//   credit_note, debit_note                           PurchaseBill,CreditNote,DebitNote}Form.jsx, each export default function X({ book,
//                                                     can, onDone }), found at build time (import.meta.glob), so the shell builds while
//                                                     they land; until S2's receipt and payment forms are here VoucherForm types those
//                                                     two, and the four invoice-style types say they are coming in this build
//
// A sales invoice may open with lines from orders (own invoicing: the Pending Orders report's Bill): ?party=<ledger>&order_lines=<id,…>
// is handed to the form as its preset, { party_ledger_id, from_order_lines }.
//
// Esc from the form returns to where the user came from (the shell's back: ShellKeys.jsx); a saved voucher opens in the Day Book
// (/general-accounting/vouchers?voucher=<id>), in place of the entry, so Back does not reopen an empty form. A login that cannot enter
// vouchers, a type that is not one, or a form not in this copy yet, is told so in a dialog (EntryNotice): drawn over a page, voucher
// entry has no page part on show, so a notice there would be seen by no one while the page underneath sat deaf until Esc (final
// review F5). Esc closes it, back where the user came from.
import { Suspense, useRef } from 'react';
import { gaLazy } from '../../../lib/general-accounting/gaLazy.js';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { PageHeader } from '../../ui.jsx';
import VoucherForm from '../VoucherForm.jsx';
import { GA_VOUCHER_ROUTE_TYPES, gaPath, gaVoucherRouteType } from '../../../lib/general-accounting/nav.js';
import { GA_VOUCHER_FORM_LOADERS } from '../../../lib/general-accounting/voucherForms.js';
import GaDialog from './GaDialog.jsx';
import { Kbd } from './GaMenu.jsx';
import { useGaShell } from './context.js';
import { useGaCrumb } from './ModuleHeader.jsx';

// S2's forms, by the contracted file names.
const ARAP = Object.fromEntries(GA_VOUCHER_ROUTE_TYPES.filter(t => t.arap).map(t => {
  const loader = GA_VOUCHER_FORM_LOADERS[t.arap];
  return [t.arap, loader ? gaLazy(loader) : null];
}));

const Loading = () => <div className="py-16 text-center text-sm text-gray-400">Loading…</div>;

// What voucher entry says in place of a form, as a dialog: portalled to <body>, so it shows whether voucher entry is reached directly
// or drawn over a page, and its Esc is its own (onClose: the shell's back). Reached directly, the page part keeps its header, as today.
function EntryNotice({ title, book, onClose, children }) {
  return (
    <div>
      <PageHeader title={title} subtitle={book.name} />
      <GaDialog open onClose={onClose} title={title} subtitle={book.name} keys={[{ key: 'Esc', label: 'Go back' }]}>
        <p className="text-sm text-[#1D1D1F]">{children}</p>
      </GaDialog>
    </div>
  );
}

export default function VoucherEntry({ book, can }) {
  const { type } = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const shell = useGaShell();
  const spec = gaVoucherRouteType(type);
  const saved = useRef(null);
  useGaCrumb(spec ? `New ${spec.label}` : 'Voucher entry');

  if (!spec) {
    return <EntryNotice title="No such voucher type" book={book} onClose={shell.back}>No voucher type of General Accounting is called “{type}”.</EntryNotice>;
  }
  if (!can('enter')) {
    return <EntryNotice title={`New ${spec.label}`} book={book} onClose={shell.back}>This login can't enter vouchers in {book.name}.</EntryNotice>;
  }

  // A saved voucher opens; anything else goes back where the user came from. S1's VoucherForm hands back the voucher, S2's forms
  // { voucher, posted } (the receivables workspace reads `posted` too), and a form that was left, null. It opens straight in the Day
  // Book (?voucher=), not through vouchers/:id, whose VoucherOpen only redirects there (final review F11): no redirect hop, and reached
  // directly, no empty page area on show while the Day Book is held.
  const finish = result => {
    const voucher = result && typeof result === 'object' && 'voucher' in result ? result.voucher : result;
    const id = voucher?.id ?? saved.current?.id;
    if (Number.isInteger(id)) navigate(gaPath(`vouchers?voucher=${id}`), { replace: true });
    else shell.back();
  };

  const Arap = spec.arap ? ARAP[spec.arap] : null;
  const partyId = /^\d+$/.test(search.get('party') ?? '') ? Number(search.get('party')) : null;
  const lines = (search.get('order_lines') ?? '').split(',').filter(x => /^\d+$/.test(x)).map(Number);
  const preset = partyId == null ? null : { party_ledger_id: partyId, ...(lines.length ? { from_order_lines: lines } : {}) };
  if (Arap) {
    return (
      <div>
        <PageHeader title={`New ${spec.label}`} subtitle={`${book.name} · ${spec.key}`} />
        <Suspense fallback={<Loading />}>
          <Arap book={book} can={can} onDone={finish} preset={preset} />
        </Suspense>
      </div>
    );
  }
  if (spec.form === 'VoucherForm' || spec.fallback === 'VoucherForm') {
    return (
      <div>
        <PageHeader title={`New ${spec.label}`} subtitle={`${book.name} · ${spec.key}`} />
        <p className="text-sm text-[#6E6E73]">The voucher form is open. <Kbd>Esc</Kbd> closes it and goes back.</p>
        <VoucherForm book={book} type={spec.type} onSaved={voucher => { saved.current = voucher; }} onClose={() => finish(null)} />
      </div>
    );
  }
  return <EntryNotice title={`New ${spec.label}`} book={book} onClose={shell.back}>The {spec.label} form is being built in this round of General Accounting and has not landed in this copy yet.</EntryNotice>;
}
