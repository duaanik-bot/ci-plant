// The current date and period of General Accounting, shared by every screen — Tally's F2 (change the date a voucher is
// entered on, or the period a report covers) and Alt+F2 (the period for the whole session).
//
//   const { date, from, to, setDate, setPeriod } = useGaPeriod();
//
// With no GaPeriodProvider above it (a screen rendered on its own, a test), useGaPeriod answers today's date and the
// Indian financial year that holds it (1 April to 31 March), and its setters do nothing, so a screen can rely on it from
// the day it is written. The shell mounts the provider; it keeps the choice for the tab's session only.
// Dates are 'YYYY-MM-DD' strings in local time, as everywhere in General Accounting. No JSX: this is a .js file.
import { createContext, createElement, useCallback, useContext, useMemo, useState } from 'react';
import { sessionStore } from '../safeStorage.js';

const pad = n => String(n).padStart(2, '0');
export const gaToday = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const isDay = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

// The financial year (1 April – 31 March) that holds a date.
export function gaFyOf(day = gaToday()) {
  const [y, m] = day.split('-').map(Number);
  const start = m >= 4 ? y : y - 1;
  return { from: `${start}-04-01`, to: `${start + 1}-03-31`, label: `${start}-${String((start + 1) % 100).padStart(2, '0')}` };
}

const STORE = 'ga_period';
function remembered() {
  try {
    const v = JSON.parse(sessionStore.getItem(STORE) || 'null');
    if (v && isDay(v.date) && isDay(v.from) && isDay(v.to) && v.from <= v.to) return v;
  } catch { /* storage off or garbage: start afresh */ }
  return null;
}

const fallback = () => {
  const date = gaToday();
  const fy = gaFyOf(date);
  return { date, from: fy.from, to: fy.to, setDate: () => {}, setPeriod: () => {}, provided: false };
};

export const GaPeriodContext = createContext(null);

export function GaPeriodProvider({ children }) {
  const [state, setState] = useState(() => {
    const kept = typeof window === 'undefined' ? null : remembered();
    if (kept) return kept;
    const date = gaToday();
    const fy = gaFyOf(date);
    return { date, from: fy.from, to: fy.to };
  });
  const keep = next => { try { sessionStore.setItem(STORE, JSON.stringify(next)); } catch { /* fine */ } return next; };
  const setDate = useCallback(date => { if (isDay(date)) setState(s => keep({ ...s, date })); }, []);
  const setPeriod = useCallback((from, to) => { if (isDay(from) && isDay(to) && from <= to) setState(s => keep({ ...s, from, to })); }, []);
  const value = useMemo(() => ({ ...state, setDate, setPeriod, provided: true }), [state, setDate, setPeriod]);
  return createElement(GaPeriodContext.Provider, { value }, children);
}

export function useGaPeriod() {
  const ctx = useContext(GaPeriodContext);
  return ctx || fallback();
}
