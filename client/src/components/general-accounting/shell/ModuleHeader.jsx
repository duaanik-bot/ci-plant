// ModuleHeader: the slim header over every screen of General Accounting (S9, master design §8.6, §8.8) —
//
//   left    the drill path of this visit (Gateway › Balance Sheet › Ledger: Northwind (Demo) › SV/12): each step a link back, and Esc
//           walks back up it one step at a time (the shell keeps the steps: ShellKeys.jsx; a screen names its own step with
//           useGaCrumb)
//   middle  the find bar (Alt+F): masters and transactions, through the command palette's Find
//   right   the top menu with its keys: Company (Alt+K) · Data (Alt+Y) · Import (Alt+O) · Export (Alt+E) · Share (Alt+M) · Print (Alt+P)
//           · Help (F1)
//
// The shell draws it; a screen does nothing for it but name its step:
//   useGaCrumb(`Ledger: ${ledger.name}`);          the current step's label (else the screen's own title, nav.js GA_ROUTES)
// Hidden on paper.
import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { Search } from 'lucide-react';
import { gaRouteOf } from '../../../lib/general-accounting/nav.js';
import { Kbd } from './GaMenu.jsx';
import { useGaShell } from './context.js';

const TOP = [
  ['Company', 'Alt+K', 'menuCompany'], ['Data', 'Alt+Y', 'menuData'], ['Import', 'Alt+O', 'menuImport'], ['Export', 'Alt+E', 'menuExport'],
  ['Share', 'Alt+M', 'menuShare'], ['Print', 'Alt+P', 'menuPrint'], ['Help', 'F1', 'sheet'],
];
const MAX_STEPS = 5;

// Name the step this screen is on, for the drill path. `label` may change as the screen changes what it shows.
export function useGaCrumb(label) {
  const shell = useGaShell();
  const { key } = useLocation();
  useEffect(() => {
    if (label) shell.nameStep?.(key, String(label));
  }, [key, label]); // eslint-disable-line react-hooks/exhaustive-deps
}

// The label of a step: what the screen named it, else the title of its route.
export function gaStepLabel(step, names) {
  return names?.[step.key] || gaRouteOf(step.path)?.title || 'Screen';
}

export function DrillPath() {
  const shell = useGaShell();
  const steps = shell.steps ?? [];
  if (steps.length < 2) return <span className="truncate text-xs font-semibold text-[#86868B]">{steps[0] ? gaStepLabel(steps[0], shell.names) : 'General Accounting'}</span>;
  const shown = steps.length > MAX_STEPS ? steps.slice(-MAX_STEPS) : steps;
  const skipped = steps.length - shown.length;
  return (
    <nav aria-label="Drill path" className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-[#86868B]">
      {skipped > 0 && <span aria-hidden>…</span>}
      {shown.map((step, i) => {
        const index = skipped + i;
        const last = index === steps.length - 1;
        return (
          <span key={step.key} className="flex min-w-0 items-center gap-1.5">
            {i > 0 && <span aria-hidden className="text-[#C7C7CC]">›</span>}
            {last
              ? <span aria-current="page" className="truncate text-[#1D1D1F]">{gaStepLabel(step, shell.names)}</span>
              : <button type="button" onClick={() => shell.backTo?.(index)} className="truncate hover:text-[#0064D2]">{gaStepLabel(step, shell.names)}</button>}
          </span>
        );
      })}
      <span className="ml-1 hidden shrink-0 font-normal sm:inline"><Kbd>Esc</Kbd></span>
    </nav>
  );
}

export default function ModuleHeader() {
  const shell = useGaShell();
  return (
    <div className="no-print mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[20px] border border-white/60 bg-white/55 px-3 py-2 shadow-[inset_0_1px_0_rgba(255,255,255,0.8)] backdrop-blur-xl">
      <div className="min-w-0 flex-1 basis-56"><DrillPath /></div>
      <button type="button" onClick={() => shell.run('find')} aria-label="Find (Alt+F)"
        className="flex h-8 min-w-[220px] flex-1 basis-64 items-center gap-2 rounded-full border border-[#1D1D1F]/[0.08] bg-white/80 px-3 text-left text-xs text-[#86868B] transition-colors hover:border-[#0064D2]/30 lg:max-w-md">
        <Search size={13} aria-hidden />
        <span className="flex-1 truncate">Find a ledger, party, GSTIN, voucher, amount…</span>
        <Kbd>Alt + F</Kbd>
      </button>
      <div role="menubar" aria-label="Top menu" className="flex flex-wrap items-center gap-1">
        {TOP.map(([label, key, run]) => (
          <button key={label} type="button" role="menuitem" data-ga-top onClick={() => shell.run(run)} title={`${label} (${key.replace('+', ' + ')})`}
            className="flex items-center gap-1 rounded-full px-2.5 py-1.5 text-xs font-semibold text-[#1D1D1F] transition-colors hover:bg-[#1D1D1F]/[0.06]">
            {label}<span className="hidden font-mono text-[10px] font-medium text-[#86868B] xl:inline">{key}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
