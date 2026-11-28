// Migration: bringing the books over from Tally and spreadsheets (design 2026-11-20 §8.8; master design rows A "Migration", B53, C1;
// route /general-accounting/migration). Props: { me, book, can, setBook, reloadMe }, as every page of the shell is given.
//
//   /general-accounting/migration              start an import (a Tally XML export, or a filled template), the templates, the imports made
//                                              before, the mappings the book remembers (components/general-accounting/intake/MigrationStart.jsx)
//   /general-accounting/migration?import=<id>  one import: map, check, dry run, commit, reconcile (intake/MigrationImport.jsx)
//   /general-accounting/migration?view=items   Migration › Items: Tally's stock items and parties matched to the ERP's, and the ERP
//                                              additions list (intake/MigrationItems.jsx; design 2026-11-27)
//
// Masters are made through the chart of accounts' own functions; vouchers are posted through the normal path (drafts, then submitted
// by the committing Approver) with their GUIDs, so nothing is posted twice. The opening balances import (Setup › Opening Balances) stays
// as it is; a masters import can hand its openings to it.
import { useSearchParams } from 'react-router-dom';
import MigrationImport from '../../components/general-accounting/intake/MigrationImport.jsx';
import MigrationItems from '../../components/general-accounting/intake/MigrationItems.jsx';
import MigrationStart from '../../components/general-accounting/intake/MigrationStart.jsx';
import { gaQueryWith } from '../../lib/general-accounting/page.js';

export default function Migration({ book, can }) {
  const [params, setParams] = useSearchParams();
  const raw = params.get('import');
  const id = raw && /^[0-9]{1,10}$/.test(raw) ? Number(raw) : null;
  const open = importId => setParams(gaQueryWith(params, { import: importId == null ? null : String(importId), view: null }));
  const items = () => setParams(gaQueryWith(params, { import: null, view: 'items' }));
  if (!can('view')) return <p className="py-20 text-center text-sm text-slate-500">This login can't read these books.</p>;
  if (params.get('view') === 'items') return <MigrationItems book={book} can={can} onBack={() => open(null)} />;
  return id != null
    ? <MigrationImport key={id} book={book} can={can} id={id} onBack={() => open(null)} />
    : <MigrationStart book={book} can={can} onOpen={open} onItems={items} />;
}
