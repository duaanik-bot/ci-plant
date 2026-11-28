// Starts every code load it is given, once, and returns how many it started. A load that rejects, or a loader that throws,
// stops none of the others. The raw loaders are passed, never gaLazy's: a counted preload would hold every switch in the module's
// first seconds (ruling R8). A rejection still fires Vite's vite:preloadError, which index.html handles; that is by design, at
// module open only (spec 8.4).
export function gaLoadAhead(loaders) {
  let started = 0;
  for (const load of loaders) {
    try {
      Promise.resolve(load()).catch(() => {});
    } catch {
      // A loader that throws at once counts as started and costs the others nothing.
    }
    started += 1;
  }
  return started;
}
