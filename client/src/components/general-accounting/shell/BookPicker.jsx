// BookPicker: F3, Tally's Switch Company — S9. The books this login holds a General Accounting grant on, each with its code letter
// lit; Up/Down and Enter, or the book's first letter, pick one, and the shell moves to it through setBook (the one door by which the
// book changes, GeneralAccounting.jsx). A login with one book is told so instead (ShellKeys.jsx never opens this for it).
import { useState } from 'react';
import Modal from './GaDialog.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { gaRoleLabel } from '../../../lib/general-accounting/setup.js';
import { Kbd } from './GaMenu.jsx';

export default function BookPicker({ books, current, onPick, onClose }) {
  const start = Math.max(0, books.findIndex(b => b.id === current));
  const [lit, setLit] = useState(start);
  const choose = index => { const b = books[index]; if (b) { onPick(b.id); onClose(); } };
  // Each book's first letter of its code picks it, when no two books share one.
  const letters = books.map(b => String(b.code || b.name || '?')[0].toUpperCase());
  useGaHotkeys([
    { key: 'Down', label: 'Next book', run: () => setLit(i => Math.min(books.length - 1, i + 1)) },
    { key: 'Up', label: 'Previous book', run: () => setLit(i => Math.max(0, i - 1)) },
    { key: 'Enter', label: 'Open the book', run: () => choose(lit) },
    ...books.map((b, i) => (letters.indexOf(letters[i]) === letters.lastIndexOf(letters[i])
      ? { key: letters[i], label: `Open ${b.name}`, run: () => choose(i) } : null)).filter(Boolean),
  ], { scope: 'Switch book' });
  return (
    <Modal open onClose={onClose} title="Switch book · F3">
      <div role="listbox" aria-label="Books" className="flex flex-col gap-1">
        {books.map((b, i) => (
          <button key={b.id} type="button" role="option" aria-selected={i === lit} onMouseEnter={() => setLit(i)} onClick={() => choose(i)}
            className={`flex items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm ${i === lit ? 'bg-[#E1EFFF] shadow-[inset_0_0_0_1px_rgba(0,100,210,0.18)]' : 'hover:bg-[#1D1D1F]/[0.04]'}`}>
            <Kbd>{b.code}</Kbd>
            <span className="min-w-0 flex-1">
              <span className="block font-semibold text-[#1D1D1F]">{b.name}</span>
              <span className="block text-xs text-[#6E6E73]">{(b.roles ?? []).map(gaRoleLabel).join(' · ')}{b.id === current ? ' · open now' : ''}</span>
            </span>
          </button>
        ))}
      </div>
    </Modal>
  );
}
