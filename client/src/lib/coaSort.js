// COA Register sort keys (owner, 15 Dec 2026: "put the latest COA at the top"). The table's generic sort reads text
// as a number, a date or plain text, so "DPP/26-27/196" sorted above "CI/26-27/0730" and "CI-COA-0526" only sorted
// because it happens to parse as the year 526. These give each column a plain number, newest = largest.

const DAY = 86400000;
// whole days since 1970 of a date-ish value; 0 when there is none
export function dayNumber(v) {
  if (!v) return 0;
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v).slice(0, 10));
  return Number.isFinite(t) ? Math.floor(t / DAY) : 0;
}
// the number at the end of "CI-COA-0526", "CI/26-27/0730", "DPP/26-27/196"; 0 when there is none
export function trailingNumber(s) {
  const m = /(\d+)\s*$/.exec(String(s ?? ''));
  return m ? Number(m[1]) : 0;
}

// COA No.: the COA number first, then the day it was made (a COA without a number sorts by its day, below the rest).
export const coaSortKey = r => trailingNumber(r?.coa_no) * 1e5 + dayNumber(r?.date_generated);
// Invoice: the invoice day first, then its number — so a series prefix (CI, DPP) never jumps the order.
export const invoiceSortKey = r => dayNumber(r?.invoice_date) * 1e7 + trailingNumber(r?.invoice_no);
