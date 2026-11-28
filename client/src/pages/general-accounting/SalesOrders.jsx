// SalesOrders: General Accounting's own sales orders — the customers' POs this book bills (design docs/superpowers/specs/2026-11-21-ga-own-
// invoicing-design.md §8.6; plan docs/superpowers/plans/2026-11-23-ga-own-invoicing.md Task 20). Props: { me, book, can, setBook }, as every
// page of the shell is given.
//
//   /general-accounting/sales-orders          the list: Open · Billed · Closed · Cancelled, a party filter (trade/SalesOrderList)
//   /general-accounting/sales-orders/new      a new order — Ctrl+F8 from anywhere, Tally's Sales Order (trade/SalesOrderForm)
//   /general-accounting/sales-orders/<id>     that order: its lines, what is billed and pending on each, close short, reopen, cancel
//
// A new order once saved is shown as the kept one (its address replaces /new, so Back goes to the list, not to a blank form). An invoice
// bills an order's lines from the invoice (F4 From orders); the Pending sales orders report lists what is left across every order.
import { useNavigate, useParams } from 'react-router-dom';
import SalesOrderList from '../../components/general-accounting/trade/SalesOrderList.jsx';
import SalesOrderForm from '../../components/general-accounting/trade/SalesOrderForm.jsx';
import { gaPath } from '../../lib/general-accounting/nav.js';

export default function SalesOrders({ book, can }) {
  const navigate = useNavigate();
  const rest = String(useParams()['*'] ?? '').split('/')[0];
  const toList = () => navigate(gaPath('sales-orders'));
  if (rest === 'new' || /^\d+$/.test(rest)) {
    const orderId = rest === 'new' ? null : Number(rest);
    return (
      <SalesOrderForm key={`${book.id}:${rest}`} book={book} can={can} orderId={orderId} onClose={toList}
        onSaved={id => navigate(gaPath(`sales-orders/${id}`), { replace: true })} />
    );
  }
  return <SalesOrderList key={book.id} book={book} can={can} onOpen={id => navigate(gaPath(`sales-orders/${id}`))} onNew={() => navigate(gaPath('sales-orders/new'))} />;
}
