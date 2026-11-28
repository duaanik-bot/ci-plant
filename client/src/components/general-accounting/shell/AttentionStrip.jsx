// AttentionStrip: what needs me, a line of chips inside the Gateway's panel, under its head (S9, master design §3; compact since the
// Gateway block came first, design 2026-11-21 §A) — approvals waiting, drafts an approver sent back, overdue receivables, payables
// falling due, compliance due, bank lines to match, integration exceptions, my tasks, documents to review and my drafts. Each chip
// opens its screen. It draws what GET /general-accounting/books/:bookId/attention answered (server/src/ga-search.js): a figure this
// login is not one to see (a whole-book figure for a login limited to some departments; the approval queue of a login that approves
// nothing) is no chip at all, and a figure that is 0 is a quiet chip, so the strip says "nothing waiting" in so many words rather
// than by leaving things out. Ctrl+Alt+S puts the keyboard on its first chip.
//
//   <AttentionStrip answer={answer} failed={failed} onRetry={reload} onOpen={to => …} focusRef={ref} />
import { gaFormatINR } from '../../../lib/general-accounting/money.js';
import { Button } from '../../ui.jsx';
import { gaAttentionChips } from './model.js';

const TITLE = 'text-[11px] font-bold uppercase tracking-[0.12em] text-[#86868B]';

export default function AttentionStrip({ answer, failed, onRetry, onOpen, focusRef }) {
  if (!answer) {
    return (
      <div className="flex min-h-[28px] flex-wrap items-center gap-3">
        <span className="text-xs text-[#6E6E73]">{failed ? "What needs you couldn't be loaded." : 'Looking at what needs you…'}</span>
        {failed && <Button size="sm" variant="secondary" onClick={onRetry}>Retry</Button>}
      </div>
    );
  }
  const chips = gaAttentionChips(answer, { money: gaFormatINR });
  const waiting = chips.filter(c => c.live);
  return (
    <section aria-label="Attention">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={`${TITLE} mr-1`}>What needs you</span>
        <span className="mr-1 text-[11px] font-medium text-[#86868B]">
          {waiting.length ? `${waiting.length} ${waiting.length === 1 ? 'thing' : 'things'} waiting` : 'Nothing waiting'}
          {failed ? ' · the last refresh failed' : ''}
        </span>
        {chips.map((chip, i) => (
          <button key={chip.id} type="button" ref={i === 0 ? focusRef : undefined} onClick={() => onOpen(chip.to)}
            className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs transition-colors duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0064D2]/40
              ${chip.live
                ? (chip.urgent ? 'bg-amber-50 text-[#1D1D1F] shadow-[inset_0_0_0_1px_rgba(180,83,9,0.20)] hover:bg-amber-100/70' : 'bg-[#E1EFFF] text-[#1D1D1F] shadow-[inset_0_0_0_1px_rgba(0,100,210,0.16)] hover:bg-[#d4e7ff]')
                : 'bg-[#1D1D1F]/[0.035] text-[#86868B] hover:bg-[#1D1D1F]/[0.07]'}`}>
            <span className={`font-extrabold tabular-nums ${chip.live ? (chip.urgent ? 'text-amber-700' : 'text-[#0064D2]') : 'text-[#A1A1A6]'}`}>{chip.count}</span>
            <span className="font-semibold">{chip.label}</span>
            {chip.note && <span className="tabular-nums text-[#6E6E73]">· {chip.note}</span>}
          </button>
        ))}
      </div>
      {answer.scoped && (
        <p className="mt-1.5 text-xs text-[#86868B]">This login sees its own departments: its drafts, its tasks and its departments' vouchers.</p>
      )}
    </section>
  );
}
