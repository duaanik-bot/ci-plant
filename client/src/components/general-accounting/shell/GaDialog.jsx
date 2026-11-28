// GaDialog: General Accounting's own pop-up (design 2026-11-21 §B). The shared Modal's props (`open, onClose, title, children,
// footer, wide, size, layer`) plus an `icon` (a lucide component) for the head's tile, a `subtitle` under the title, and `keys`
// (`[{ key: 'Ctrl+A', label: 'Accept' }]`) drawn as chips at the foot's left, the buttons (`footer`) on its right.
//
//   <GaDialog open onClose={…} title="Voucher" icon={Receipt} subtitle="Sales · Alt+F8" size="lg" keys={[{ key: 'Esc', label: 'Close' }]}>
//
// Sizes: md (default) max-w-2xl, lg max-w-3xl, wide (or the `wide` prop) max-w-5xl, xl max-w-[1400px]. Same house style as the shared
// Modal (glass panel, shadow-modal, liquidPop), portalled to <body>, `data-ci-overlay` on the root (GA's keyboard layer stands back
// while one is open), Esc and a click on the backdrop close. On a phone the shared Modal's bottom sheet takes over with the same
// props, so touch behaviour is unchanged: this file is the one place in GA that imports the shared Modal.
//
// Esc closes the GaDialog on top, and that one only (review, 2026-11-21). Every open GaDialog is on one stack
// (lib/general-accounting/dialogStack.js) in the order it opened, and ONE listener on window hands each Esc to the top of it — so a
// GaDialog opened over another never closes the one beneath on the same press, whatever order their owners re-render in. A dialog
// keeps its place for as long as it is open (a new onClose does not lift it), and leaves when it closes or unmounts. An Esc a key
// binding already took (GA's keyboard layer stops it before it reaches window; anything that calls preventDefault) is left alone. On
// the phone tier the shared Modal closes on its own Esc, so this one keeps its place on the stack and stands aside.
//
// On a tablet the panel's height follows the VISUAL viewport while it is open, as the shared Modal's does on every touch tier (final
// review, 2026-11-21): an on-screen keyboard shrinks the visual viewport, not the layout one, and an iPad's once put a 92vh dialog's
// Save behind the keys. With a mouse there is no keyboard to raise, and the panel keeps 92vh (96vh for xl). The phone's sheet is the
// shared Modal's, which tracks it itself.
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { Modal as SharedModal } from '../../ui.jsx';
import { gaDialogStack } from '../../../lib/general-accounting/dialogStack.js';
import { isTouchTier, useTier } from '../../../lib/tier.js';
import { Kbd } from './GaMenu.jsx';
import { useGaScreen } from '../../../lib/general-accounting/screenContext.js';
import { gaScreenShowsDialogs } from '../../../lib/general-accounting/screens.js';

const GA_DIALOG_WIDTH = { md: 'max-w-2xl', lg: 'max-w-3xl', wide: 'max-w-5xl', xl: 'max-w-[1400px]' };

const GA_DIALOGS = gaDialogStack();
let listening = false;
const onEscape = e => { if (e.key === 'Escape' && !e.defaultPrevented) GA_DIALOGS.escape(); };

export default function GaDialog({ open, onClose, title, children, footer, wide, size, layer, icon: Icon, subtitle, keys }) {
  const tier = useTier();
  const { role } = useGaScreen();
  // A dialog waits while its screen is being prepared unseen: it is drawn, and its Esc taken, only once the screen is on show.
  const shown = open && gaScreenShowsDialogs(role);
  const phone = tier === 'phone';
  const touch = isTouchTier(tier);
  // The visual viewport's height while open on a tablet (null with a mouse, or before the first reading).
  const [vvh, setVvh] = useState(null);
  useEffect(() => {
    if (!shown || !touch || phone || typeof window === 'undefined' || !window.visualViewport) return undefined;
    const vv = window.visualViewport;
    const sync = () => setVvh(vv.height);
    sync();
    vv.addEventListener('resize', sync);
    return () => { vv.removeEventListener('resize', sync); setVvh(null); };
  }, [shown, touch, phone]);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const phoneRef = useRef(phone);
  phoneRef.current = phone;
  useEffect(() => {
    if (!shown) return undefined;
    const me = { close: () => { if (!phoneRef.current) closeRef.current?.(); } };
    GA_DIALOGS.open(me);
    if (!listening && typeof window !== 'undefined') {
      window.addEventListener('keydown', onEscape);
      listening = true;
    }
    return () => GA_DIALOGS.shut(me);
  }, [shown]);
  if (!shown) return null;
  if (phone) {
    return <SharedModal open onClose={onClose} title={title} footer={footer} wide={wide} size={size} layer={layer}>{children}</SharedModal>;
  }
  const width = GA_DIALOG_WIDTH[size] || (wide ? GA_DIALOG_WIDTH.wide : GA_DIALOG_WIDTH.md);
  const layerClass = layer === 'nested' ? 'z-[90]' : 'z-50';
  const hasFoot = (keys && keys.length) || footer;
  return createPortal(
    <div data-ci-overlay className={`fixed inset-0 ${layerClass} flex items-center justify-center p-4 animate-fadeIn`}>
      <div className="absolute inset-0 bg-[#1D1D1F]/[0.34] backdrop-blur-[8px] backdrop-saturate-150" onClick={onClose} />
      <div role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : undefined}
        className={`relative flex w-full ${width} animate-liquidPop flex-col overflow-hidden rounded-[28px] border border-white/75 bg-white/80 shadow-modal backdrop-blur-2xl`}
        style={{ maxHeight: vvh ? `${Math.round(vvh - 24)}px` : (size === 'xl' ? '96vh' : '92vh') }}>
        <div className="flex items-center gap-3 border-b border-[#1D1D1F]/[0.06] bg-white/40 px-5 py-4">
          {Icon && (
            <span aria-hidden className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-[#0064D2]/[0.10] text-[#0064D2]">
              <Icon size={20} strokeWidth={2} />
            </span>
          )}
          <div className="min-w-0 flex-1">
            <h3 className="break-words text-base font-bold tracking-[-0.01em] text-[#1D1D1F]">{title}</h3>
            {subtitle && <p className="mt-0.5 break-words text-xs text-[#6E6E73]">{subtitle}</p>}
          </div>
          <button type="button" onClick={onClose} aria-label="Close (Esc)"
            className="flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-[#1D1D1F]/[0.05] px-2.5 text-[11px] font-semibold text-[#6E6E73] transition-colors duration-150 hover:bg-[#1D1D1F]/[0.10] hover:text-[#1D1D1F]">
            Esc <X size={14} />
          </button>
        </div>
        <div className="ci-modal-body flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {hasFoot && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-[#1D1D1F]/[0.06] bg-white/40 px-5 py-3.5">
            {keys && keys.length > 0 && (
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-[#6E6E73]">
                {keys.map(k => (
                  <span key={`${k.key}-${k.label}`} className="flex items-center gap-1.5"><Kbd>{k.key}</Kbd>{k.label}</span>
                ))}
              </div>
            )}
            {footer && <div className="ml-auto flex flex-wrap justify-end gap-2">{footer}</div>}
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}
