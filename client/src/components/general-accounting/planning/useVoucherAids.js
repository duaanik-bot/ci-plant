// What the voucher form reads beside its own lines (the Planning slice's, design 2026-11-20 §8.1, master design §8 item 4):
//
//   dimensions   the book's dimensions with their values (GET …/dimensions), for each line's dimension pickers
//   masters      every ledger's master by id (GET …/ledger-master): its group's nature (which dimensions a line is asked for) and its
//                default dimensions (what a line on it starts with)
//   balances     each ledger's balance as at the voucher's date (GET …/ledger-balances?to=), Tally's "Cur Bal" beside a picked ledger
//   planning     the draft's entry class and auto-reverse day (GET /general-accounting/vouchers/:id/planning) — for a new voucher
//                { entry_class: 'regular', auto_reverse_on: null } at once; for a draft being edited null until it comes, and
//                { …, failed: true } if it does not, when the form leaves the flags exactly as they are
//
// Each is read once (the balances again when the date moves to another real day). A read that fails leaves its part empty: the form
// still takes a voucher without it, and says so where it matters.
import { useEffect, useState } from 'react';
import { api } from '../../../api.js';
import { gaIsValidDate } from '../../../lib/general-accounting/fy.js';

const REGULAR = Object.freeze({ entry_class: 'regular', auto_reverse_on: null });

export default function useVoucherAids(bookId, { date, voucherId = null } = {}) {
  const [dimensions, setDimensions] = useState([]);
  const [masters, setMasters] = useState(() => new Map());
  const [balances, setBalances] = useState({});
  const [planning, setPlanning] = useState(voucherId ? null : REGULAR);

  useEffect(() => {
    let live = true;
    api.get(`/general-accounting/books/${bookId}/dimensions`).then(a => { if (live) setDimensions(a.dimensions ?? []); }).catch(() => {});
    api.get(`/general-accounting/books/${bookId}/ledger-master`)
      .then(a => { if (live) setMasters(new Map((a.ledgers ?? []).map(l => [l.id, l]))); }).catch(() => {});
    return () => { live = false; };
  }, [bookId]);

  useEffect(() => {
    if (!voucherId) { setPlanning(REGULAR); return undefined; }
    let live = true;
    api.get(`/general-accounting/vouchers/${voucherId}/planning`)
      .then(a => { if (live) setPlanning({ entry_class: a.planning.entry_class, auto_reverse_on: a.planning.auto_reverse_on ?? null }); })
      .catch(() => { if (live) setPlanning({ ...REGULAR, failed: true }); });
    return () => { live = false; };
  }, [voucherId]);

  const day = gaIsValidDate(date) ? date : null;
  useEffect(() => {
    if (!day) return undefined;
    let live = true;
    api.get(`/general-accounting/books/${bookId}/ledger-balances?to=${day}`).then(a => { if (live) setBalances(a.balances ?? {}); }).catch(() => {});
    return () => { live = false; };
  }, [bookId, day]);

  return { dimensions: dimensions.filter(d => d.active !== false), masters, balances, planning };
}
