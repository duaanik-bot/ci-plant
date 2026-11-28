// MenuDialog: a top menu of the keyboard layer (S9) — Alt+K book, Alt+Y data, Alt+Z exchange, Alt+O import, Alt+E export, Alt+M
// share, Alt+P print — and the menus a key opens from any screen (F10's vouchers and masters), in GaDialog. The menu's keys
// are its own while it is open (a letter opens its item, Esc closes it, as every dialog of the ERP closes). A menu of more than
// six items is bigger (size lg), its groups in up to three columns, and searchable (`/` puts the cursor in the search field).
//
//   <MenuDialog menuId="import" can={can} canExport={book.can_export} onPick={item => …} onClose={() => …} />
//
// An item that cannot run on this screen (the export of a screen that has none) is still drawn: the shell's handler says why when
// it is picked, instead of doing nothing.
import { ListTree } from 'lucide-react';
import GaDialog from './GaDialog.jsx';
import GaMenu from './GaMenu.jsx';
import { GA_MENUS } from './model.js';

const BIG_MENU = 6;
const KEYS = Object.freeze([
  { key: '↑↓', label: 'Move' }, { key: 'Enter', label: 'Open' }, { key: '/', label: 'Search' }, { key: 'Esc', label: 'Close' },
]);

export default function MenuDialog({ menuId, can, canExport, onPick, onClose }) {
  const menu = GA_MENUS[menuId];
  if (!menu) return null;
  const count = menu.groups.reduce((n, g) => n + g.items.length, 0);
  const big = count > BIG_MENU;
  return (
    <GaDialog open onClose={onClose} title={menu.title} icon={ListTree} subtitle={menu.key ? `Key ${menu.key}` : undefined}
      size={big ? 'lg' : 'md'} keys={big ? KEYS : undefined}>
      <GaMenu menu={menu} can={can} canExport={canExport} onPick={onPick} scope={`${menu.title} menu`} autoFocus
        searchable={big} columns={big ? Math.min(3, menu.groups.length) : 1} />
      {menu.note && <p className="mt-3 border-t border-[#1D1D1F]/[0.06] pt-3 text-xs text-[#6E6E73]">{menu.note}</p>}
    </GaDialog>
  );
}
