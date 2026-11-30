/**
 * A /research deep run is going on: long reading with no code edits is the point, not a
 * sign of being stuck. Anti-loop leaves its "no edits yet" notice out while it runs.
 *
 * State lives on globalThis: every extension gets its own module instance.
 */

const KEY = Symbol.for("pi-client.deep-research");

function state(): { on: boolean } {
  const g = globalThis as typeof globalThis & { [KEY]?: { on: boolean } };
  if (!g[KEY]) g[KEY] = { on: false };
  return g[KEY];
}

export function deepResearchOn(): boolean {
  return state().on;
}

export function setDeepResearch(on: boolean): void {
  state().on = on;
}
