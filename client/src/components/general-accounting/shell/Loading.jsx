// The quiet line General Accounting's shell shows while something loads: the shell while it asks who this login is
// (pages/general-accounting/GeneralAccounting.jsx), the page's place while the module's first screen is prepared, and a screen on show
// while its own code arrives (GaScreens.jsx) — the same line the other pages show while they load.
export default function Loading() {
  return <div className="py-20 text-center text-sm text-gray-400">Loading…</div>;
}
