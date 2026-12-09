// ─── Phone / upright-tablet cards — which column plays which part ────────────
// A DataTable on a phone (and an iPad held upright) draws each row as a card.
// A column may say what it is on the card (`card: 'ref' | 'title' | 'subtitle' |
// 'status' | 'metric' | 'detail' | 'face' | 'actions' | 'hide'`); a column that
// does not is placed by its shape.
//
// Owner, 9 Dec 2026: "the name of the product or name of the person is not
// there. Only the number is there, and we have to open it up to view rest of
// the details." The card used to be titled by the FIRST column, and most
// registers open with a number (CI-ENQ-0007, an order no., a staff code), so the
// card read as a bare number with the name pushed under it or behind Details.
// Now, when nothing is marked as the title:
//   - the first column that holds a NAME (customer, party, product, item,
//     person, employee, vendor…) titles the card;
//   - the leading number/code column rides above it as a small reference line,
//     so the number is still there, just not in place of the name;
//   - a second name column (the product under the customer) is the subtitle.
// And the face carries the key details: when there are fewer figures than the
// face has room for, the first plain columns (not marked 'detail') fill the
// spare slots instead of waiting behind Details.
//
// A page that marks its columns explicitly keeps exactly what it asked for.

const NAME_WORDS = 'name|customer|party|company|client|vendor|supplier|buyer|consignee|product|item|carton|person|employee|staff|operator|worker|machine|description';
const NAME_KEY = new RegExp(`(^|_)(${NAME_WORDS})(_|$)`, 'i');
const NAME_LABEL = new RegExp(`\\b(${NAME_WORDS})\\b`, 'i');
// Keys that carry a name word but hold a number, a code or contact detail.
const NOT_NAME_KEY = /(^|_)(id|no|num|number|code|email|phone|mobile|count|qty|quantity|date|at|rate|price|amount|value|total|gsm)$/i;
const STATUS_KEY = /status|stage|state/i;
const STATUS_LABEL = /^(status|stage|state)$/i;

export function isNameColumn(c) {
  if (!c) return false;
  const key = String(c.key || '');
  const label = String(c.label || '');
  if (!key && !label) return false;
  if (key.startsWith('_') || c.align === 'right') return false;
  if (NOT_NAME_KEY.test(key)) return false;
  return NAME_KEY.test(key) || NAME_LABEL.test(label);
}

const isActionColumn = c => {
  const key = String(c.key || '');
  const label = String(c.label || '');
  return key.startsWith('_') || label === '' || /^actions?$/i.test(label);
};
const isStatusColumn = c => STATUS_KEY.test(String(c.key || '')) || STATUS_LABEL.test(String(c.label || '').trim());

export function classifyColumns(columns = [], faceLimit = 4) {
  const metrics = [], actions = [], details = [], face = [];
  // Columns that said nothing about the card, in table order.
  const auto = [];
  let title = null, subtitle = null, status = null, ref = null;
  for (const c of columns) {
    switch (c.card) {
      case 'hide': continue;
      // The row's number, small above the title.
      case 'ref': ref = c; continue;
      case 'title': title = c; continue;
      case 'subtitle': subtitle = c; continue;
      case 'status': status = c; continue;
      // A control or chip that must be reachable without opening Details.
      case 'face': face.push(c); continue;
      case 'metric': metrics.push(c); continue;
      case 'actions': actions.push(c); continue;
      case 'detail': details.push(c); continue;
      default: auto.push(c);
    }
  }

  let rest = auto;
  if (!title && rest.length) {
    const named = rest.find(c => isNameColumn(c));
    if (named) {
      title = named;
      // The register's number leads the row: keep it, small, above the name.
      const lead = rest[0];
      if (!ref && lead !== named && !isActionColumn(lead) && !isStatusColumn(lead) && lead.align !== 'right') ref = lead;
      rest = rest.filter(c => c !== named && c !== ref);
    } else {
      title = rest[0];
      rest = rest.slice(1);
    }
  }
  if (!subtitle) {
    const named = rest.find(c => isNameColumn(c));
    if (named) { subtitle = named; rest = rest.filter(c => c !== named); }
  }

  const autoDetails = [];
  for (const c of rest) {
    if (isActionColumn(c)) { actions.push(c); continue; }
    if (!status && isStatusColumn(c)) { status = c; continue; }
    if (c.align === 'right') { metrics.push(c); continue; }
    if (!subtitle) { subtitle = c; continue; }
    autoDetails.push(c);
  }

  // The face holds `faceLimit` figures; the rest wait behind Details. Spare
  // slots go to the first plain columns, so the key details show unopened.
  const faceMetrics = metrics.slice(0, faceLimit);
  const spare = Math.max(0, faceLimit - faceMetrics.length);
  const promoted = autoDetails.slice(0, spare);
  return {
    ref, title, subtitle, status, face,
    metrics: [...faceMetrics, ...promoted],
    actions,
    details: [...metrics.slice(faceLimit), ...autoDetails.slice(spare), ...details],
  };
}
