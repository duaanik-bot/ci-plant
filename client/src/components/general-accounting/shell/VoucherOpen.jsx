// VoucherOpen: /general-accounting/vouchers/:id (S9, master design §6) — a voucher by its own address. It opens in the Day Book, over the
// list, where the voucher's detail has always opened (Vouchers.jsx: ?voucher=<id>, which a bell link and a reload also land on), so
// the detail keeps every action and the list stays underneath. The address is replaced, not stacked, so Back goes to where the link
// was followed from. An id that is not a whole number is no voucher.
import { Navigate, useLocation, useParams } from 'react-router-dom';
import { gaPath } from '../../../lib/general-accounting/nav.js';
import ShellNotice from './ShellNotice.jsx';

export default function VoucherOpen({ book }) {
  const { id } = useParams();
  const { search } = useLocation();
  if (!/^\d{1,10}$/.test(id ?? '')) return <ShellNotice kind="missing" book={book} />;
  const params = new URLSearchParams(search);
  params.set('voucher', id);
  return <Navigate to={gaPath(`vouchers?${params}`)} replace />;
}
