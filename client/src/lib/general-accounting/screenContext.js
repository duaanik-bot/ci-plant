// Which General Accounting screen a component belongs to, and what that screen's role is right now (shown, incoming, under, over;
// lib/general-accounting/screens.js). The module's switch provides it for each screen it keeps alive; with no provider every
// component is on the screen on show, as today. `roleRef.current` is the same role, read at key time without a re-render.
import { createContext, useContext } from 'react';

export const GaScreenContext = createContext(null);

const SHOWN = { role: 'shown', roleRef: { current: 'shown' } };

export function useGaScreen() {
  return useContext(GaScreenContext) || SHOWN;
}
