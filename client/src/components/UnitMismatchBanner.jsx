// The card's refusal to print figures that do not add up — lib/sheetUnits.js
// decides, this only says it, loud enough to stop a cutter who reads nothing
// else. Red on screen and on paper (print-color-adjust keeps the fill when the
// browser would drop backgrounds).
export default function UnitMismatchBanner({ mismatch, className = '' }) {
  if (!mismatch) return null;
  return (
    <div role="alert" data-unit-mismatch
      className={`rounded border-4 border-red-700 bg-red-600 px-4 py-3 text-white [print-color-adjust:exact] [-webkit-print-color-adjust:exact] ${className}`}>
      <div className="text-2xl font-black uppercase tracking-tight">Unit mismatch — do not cut</div>
      <div className="mt-0.5 text-base font-extrabold">Call Planning. The sheet figures on this card do not add up.</div>
      <div className="mt-1.5 text-xs font-semibold leading-snug text-red-50">{mismatch.message}</div>
    </div>
  );
}
