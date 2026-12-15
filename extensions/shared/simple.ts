/**
 * Simple mode, shared across extensions (the app channel reports it with the other modes).
 * Kept on globalThis: every extension may load its own copy of this module.
 */
const KEY = Symbol.for("pi-client.simple");

function store(): { on: boolean } {
  const g = globalThis as Record<symbol, { on: boolean } | undefined>;
  return (g[KEY] ??= { on: false });
}

export function simpleOn(): boolean {
  return store().on;
}

export function setSimple(on: boolean): void {
  store().on = on;
}
