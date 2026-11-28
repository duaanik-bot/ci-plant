// The Gateway's chart arithmetic (design 2026-11-20-ga-gateway-cards-charts), PURE so the server's tests import it by relative path:
// how a rupee figure is written on a chart, and a chart's scale and ticks. (The Gateway's arrows are gateway.js'.)
// No React, no DOM: the caller hands in figures. Client code rules: no Object.hasOwn, no .at().

const MINUS = '−';
const trimZeros = text => text.replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1');

// Paise as a chart writes them, the Indian way: ₹999, ₹44.1K, ₹1.14L, ₹1.23Cr, with a true minus sign.
export function gaCompactINR(paise) {
  const n = Number(paise) || 0;
  const rupees = Math.abs(n) / 100;
  let text;
  if (rupees >= 1e7) text = `${trimZeros((rupees / 1e7).toFixed(2))}Cr`;
  else if (rupees >= 1e5) text = `${trimZeros((rupees / 1e5).toFixed(2))}L`;
  else if (rupees >= 1e3) text = `${trimZeros((rupees / 1e3).toFixed(1))}K`;
  else text = String(Math.round(rupees));
  return `${n < 0 ? MINUS : ''}₹${text}`;
}

const NICE = [1, 2, 2.5, 5];
const MAX_INTERVALS = 4;
const plainZero = v => (v === 0 ? 0 : v);   // never -0: a tick of -0 prints as "−₹0"

// A chart's value scale for figures between min and max: zero always inside (a bar grows from it), the smallest nice step (1, 2, 2.5
// or 5 times a power of ten) that spans them in at most four intervals, and its ticks from lo to hi. A range of nothing (no figure
// at all) is { lo: 0, hi: 1, ticks: [0] }: a flat baseline with a height to divide by.
export function gaChartScale(min, max) {
  const a = Math.min(Number(min) || 0, 0);
  const b = Math.max(Number(max) || 0, 0);
  if (a === 0 && b === 0) return { lo: 0, hi: 1, ticks: [0] };
  let power = Math.max(1, Math.pow(10, Math.floor(Math.log10(b - a)) - 1));
  for (let guard = 0; guard < 24; guard += 1) {
    for (const m of NICE) {
      const step = m * power;
      const lo = plainZero(Math.floor(a / step) * step);
      const hi = plainZero(Math.ceil(b / step) * step);
      const n = Math.round((hi - lo) / step);
      if (n <= MAX_INTERVALS) return { lo, hi, ticks: Array.from({ length: n + 1 }, (_, i) => plainZero(lo + i * step)) };
    }
    power *= 10;
  }
  return { lo: a, hi: b, ticks: [a, b] };
}
