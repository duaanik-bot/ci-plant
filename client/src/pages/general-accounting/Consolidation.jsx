// Consolidation (master design row C1): the consolidated trial balance, profit and loss and balance sheet of every book this login reads,
// as a page of its own at /general-accounting/consolidation. Props: { me, book, can, setBook } (the shell's).
//
// The statements themselves are components/general-accounting/core/Consolidated.jsx, the same screen the Reports page shows as its
// Consolidated tab; here it is given the shell's setBook, so "Open in <book>" from a drawer switches to that book first. The period is
// the session's (Alt+F2, useGaPeriod) until changed here (F2), and kept in the URL (?from&to) so a link is exact and Back returns to it.
import { useSearchParams } from 'react-router-dom';
import { PageHeader } from '../../components/ui.jsx';
import Consolidated from '../../components/general-accounting/core/Consolidated.jsx';
import { gaQueryWith } from '../../lib/general-accounting/page.js';
import { useGaPeriod } from '../../lib/general-accounting/period.js';
import { gaIsValidDate } from '../../lib/general-accounting/fy.js';
import { GA_CONSOLIDATION_LABEL } from '../../lib/general-accounting/core.js';

export default function Consolidation({ book, can, setBook }) {
  const period = useGaPeriod();
  const [query, setQuery] = useSearchParams();
  const pick = (key, fallback) => (gaIsValidDate(query.get(key)) ? query.get(key) : fallback);
  const from = pick('from', period.from);
  const to = pick('to', period.to);
  const onPeriod = p => setQuery(previous => gaQueryWith(previous, { from: p.from ?? from, to: p.to ?? to }), { replace: true });
  return (
    <div>
      <PageHeader title="Consolidation" subtitle={`Every book this login reads, side by side · ${GA_CONSOLIDATION_LABEL}`} />
      <Consolidated book={book} can={can} setBook={setBook} from={from > to ? to : from} to={to} onPeriod={onPeriod} />
    </div>
  );
}
