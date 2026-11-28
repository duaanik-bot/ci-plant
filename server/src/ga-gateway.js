// General Accounting — the Gateway's charts (design 2026-11-20-ga-gateway-cards-charts): sales and purchases by month, cash and bank
// at each month end, profit by month, and what customers and vendors owe by age. Read by
//   GET /general-accounting/books/:bookId/gateway-charts?on=YYYY-MM-DD&from=YYYY-MM-DD   (routes/ga-shell.js)
//
// Nothing here is computed its own way: a month's figures are the reports' own (gaExtFigures, the ledger's movement `mv` and closing
// balance, filed by the chart of accounts as the Profit & Loss and the Overview file them), and the ageing is Receivables' and
// Payables' own (gaArapAgeing), so the Gateway never disagrees with the report a chart opens. The months are those of the session
// period (Alt+F2, the financial year of the day by default) up to the Gateway's current date (F2), at most the last twelve.
//
// The charts cover the whole book: a grant limited to some departments (design §7) is answered { available: false } and nothing is
// computed for it. Not a refusal, which would put an error on that login's every Gateway.
import { gaError } from './ga-errors.js';
import { gaIsScoped } from './ga-access.js';
import { gaArapAgeing } from './ga-arap.js';
import { gaExtDate, gaExtFigures, gaLedgerKinds } from './ga-reports-ext.js';
import { plantDateStr } from './plant-calendar.js';
import { gaFyOf } from '../../client/src/lib/general-accounting/fy.js';

export const GA_GATEWAY_MONTHS_MAX = 12;
export const GA_GATEWAY_BUCKETS = '30,60,90';
const GA_SALES_GROUP = 'Sales Accounts';
const GA_PURCHASE_GROUP = 'Purchase Accounts';
const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = n => String(n).padStart(2, '0');

// The months from `from` to `on`, both real days: [{ key 'YYYY-MM', label 'Apr', from, to }], the first starting at `from`, the last
// ending at `on`, at most the last twelve. PURE.
export function gaGatewayMonths(from, on) {
  const start = gaExtDate(from, 'from');
  const end = gaExtDate(on, 'on');
  if (start === null || end === null) throw gaError(400, 'GA_BAD_INPUT', 'Say the period the charts are drawn for.', { field: start === null ? 'from' : 'on' });
  if (start > end) throw gaError(400, 'GA_BAD_INPUT', 'The period starts after the day the charts are drawn for.', { field: 'from' });
  const months = [];
  let [y, m] = start.split('-').map(Number);
  const [ey, em] = end.split('-').map(Number);
  while (y < ey || (y === ey && m <= em)) {
    const key = `${y}-${pad(m)}`;
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const first = `${key}-01`;
    const lastDay = `${key}-${pad(last)}`;
    months.push({ key, label: MONTH_LABELS[m - 1], from: first < start ? start : first, to: lastDay > end ? end : lastDay });
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return months.slice(-GA_GATEWAY_MONTHS_MAX);
}

// The days the charts are drawn for, as asked: `on` (the plant's today when none) and `from` (the start of on's financial year when
// none), checked before anyone's grant is looked at so a malformed day is a 400 whoever asks. { on, from, months }.
export function gaGatewayRange({ on: askedOn, from: askedFrom } = {}) {
  const on = gaExtDate(askedOn, 'on') ?? plantDateStr();
  const from = gaExtDate(askedFrom, 'from') ?? gaFyOf(on).start;
  return { on, from, months: gaGatewayMonths(from, on) };
}

const sum = list => list.reduce((s, v) => s + v, 0);

// The charts' figures for a book, as the route answers them (see the header).
export async function gaGatewayCharts(bookId, grant, asked = {}) {
  const { on, months } = gaGatewayRange(asked);
  if (gaIsScoped(grant)) {
    return { book_id: bookId, on, available: false, reason: "These charts cover the whole book; this login's access is limited to some departments." };
  }
  // One month after another: production's pool holds one client and waits ten seconds for it, so twelve heavy reads queued at once
  // could time out on a book with years of history (review, 2026-11-21). The same wall time, without the queue.
  const figs = [];
  for (const m of months) figs.push(await gaExtFigures(bookId, { from: m.from, to: m.to }));
  const series = figs.map(fig => {
    const kinds = gaLedgerKinds(fig.tree);
    let sales = 0;
    let purchases = 0;
    let net = 0;
    let cash = 0;
    for (const l of fig.ledgers) {
      if (kinds.isPl(l)) net -= l.mv;
      if (fig.tree.under(l.group_id, GA_SALES_GROUP)) sales -= l.mv;
      if (fig.tree.under(l.group_id, GA_PURCHASE_GROUP)) purchases += l.mv;
      if (kinds.isCash(l)) cash += l.closing;
    }
    return { sales, purchases, net, cash };
  });
  const ageing = {};
  for (const side of ['receivable', 'payable']) {
    const a = await gaArapAgeing(bookId, { side, asOn: on, buckets: GA_GATEWAY_BUCKETS });
    ageing[side] = {
      labels: a.labels, not_due_paise: a.totals.not_due_paise, buckets: a.totals.buckets,
      open_paise: a.totals.open_paise, on_account_paise: a.totals.on_account_paise,
    };
  }
  const sales = series.map(s => s.sales);
  const purchases = series.map(s => s.purchases);
  const profit = series.map(s => s.net);
  return {
    book_id: bookId, on, from: months[0].from, available: true, months,
    sales_paise: sales, purchases_paise: purchases, profit_paise: profit, cash_bank_paise: series.map(s => s.cash),
    totals: { sales_paise: sum(sales), purchases_paise: sum(purchases), profit_paise: sum(profit) },
    ageing,
  };
}
