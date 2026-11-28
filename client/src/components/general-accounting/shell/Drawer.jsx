// Drawer: General Accounting's right-side drawer (S9, master design §8.7) — details, related records, a party or a voucher, the
// RecordPanel — over the page, which keeps its place, filters and scroll underneath. Shared: every slice drops it into its screens.
//
//   <Drawer open={open} onClose={close} title="Northwind Remedies Pvt Ltd (Demo)" subtitle="Customer · Sundry Debtors"
//           width="lg" footer={<Button onClick={…}>Receive</Button>}>
//     …
//   </Drawer>
//
//   open      draw it (false draws nothing)
//   onClose   Esc, the close button and a click on the dimmed page call it
//   title     the heading; subtitle a quieter line under it
//   width     'md' (28rem, the default), 'lg' (40rem) or 'xl' (56rem); on a phone it is the whole width
//   footer    the drawer's buttons, at its foot
//   layer     'nested' for a drawer opened from inside a dialog or another drawer (it sits above it)
//   actions   small buttons beside the title (an Open-in-full link, say)
//
// It is drawn with data-ci-overlay, like every dialog of the ERP, so the shell's global keys stand back while it is open and Esc is
// its own; a screen's keys for the drawer go in its own useGaHotkeys scope. The keyboard is moved into the drawer when it opens and
// given back to where it was when it closes. Not on paper (no-print): a drawer is never what a page prints.
//
// Esc closes the drawer only if it was the top layer when the key went down: a dialog opened over it, or a picker's list open inside
// it (SearchableSelect draws its list as an overlay of its own), takes that Esc first. Whether it was on top is read in the capture
// phase, before anything handles the key: a list that closes on this very Esc can be gone from the page by the time the press comes
// back up to the window (React commits between listeners), and the drawer would then take itself for the top and close as well. A key
// a screen handles itself (the module's key layer, or a field that stops it) never reaches the closing half.
import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useGaScreen } from '../../../lib/general-accounting/screenContext.js';
import { gaScreenShowsDialogs } from '../../../lib/general-accounting/screens.js';

const WIDTH = { md: 'sm:max-w-md', lg: 'sm:max-w-[40rem]', xl: 'sm:max-w-[56rem]' };

export default function Drawer({ open, onClose, title, subtitle, width = 'md', footer, layer, actions, children }) {
  const { role } = useGaScreen();
  // A drawer waits while its screen is being prepared unseen.
  const shown = open && gaScreenShowsDialogs(role);
  const root = useRef(null);
  const panel = useRef(null);
  const before = useRef(null);
  // The latest onClose, so a parent that passes a new function every render does not move the keyboard on every render.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!shown) return undefined;
    before.current = typeof document !== 'undefined' ? document.activeElement : null;
    // Esc closes the drawer only if it was the top layer as the key went down (see the header): read on the way down, acted on on
    // the way back up.
    let wasTop = false;
    const onTop = () => {
      const layers = [...document.querySelectorAll('[data-ci-overlay]:not(.ci-select-dock)')];
      return layers[layers.length - 1] === root.current;
    };
    const seen = e => { if (e.key === 'Escape') wasTop = onTop(); };
    const onKey = e => {
      if (e.key !== 'Escape') return;
      const close = wasTop;
      wasTop = false;
      if (close) closeRef.current?.();
    };
    window.addEventListener('keydown', seen, true);
    window.addEventListener('keydown', onKey);
    const first = panel.current?.querySelector('input, select, textarea, button:not([data-drawer-close]), [href], [tabindex]:not([tabindex="-1"])');
    (first || panel.current)?.focus?.({ preventScroll: true });
    return () => {
      window.removeEventListener('keydown', seen, true);
      window.removeEventListener('keydown', onKey);
      const back = before.current;
      if (back && typeof back.focus === 'function' && document.contains(back)) back.focus({ preventScroll: true });
    };
  }, [shown]);
  if (!shown || typeof document === 'undefined') return null;
  return createPortal(
    <div ref={root} data-ci-overlay className={`no-print fixed inset-0 ${layer === 'nested' ? 'z-[90]' : 'z-50'} flex justify-end animate-fadeIn`}>
      <div className="absolute inset-0 bg-[#1D1D1F]/[0.22] backdrop-blur-[3px]" onClick={onClose} />
      <aside ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : undefined}
        className={`relative flex h-full w-full ${WIDTH[width] || WIDTH.md} flex-col border-l border-white/70 bg-white/90 shadow-modal outline-none backdrop-blur-2xl`}>
        <header className="flex items-start gap-3 border-b border-[#1D1D1F]/[0.06] bg-white/50 px-5 py-4">
          <div className="min-w-0 flex-1">
            <h3 className="break-words text-base font-bold tracking-[-0.01em] text-[#1D1D1F]">{title}</h3>
            {subtitle && <p className="mt-0.5 text-xs text-[#6E6E73]">{subtitle}</p>}
          </div>
          {actions}
          <button type="button" data-drawer-close onClick={onClose} aria-label="Close"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#1D1D1F]/[0.05] text-[#86868B] transition-colors hover:bg-[#1D1D1F]/[0.10] hover:text-[#1D1D1F]">
            <X size={15} />
          </button>
        </header>
        <div className="flex-1 overflow-y-auto overscroll-contain px-5 py-4">{children}</div>
        {footer && <footer className="flex flex-wrap justify-end gap-2 border-t border-[#1D1D1F]/[0.06] bg-white/50 px-5 py-3.5">{footer}</footer>}
      </aside>
    </div>,
    document.body,
  );
}
