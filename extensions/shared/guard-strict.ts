/**
 * Whether the guard's strict mode is on, shared by every extension (each one gets its own
 * module instance, so the flag lives on globalThis). Autopilot reads it: strict mode needs
 * someone to answer, so the user confirms before a run that it is paused for the run.
 */

const KEY = Symbol.for("pi-client.guard-strict");

function box(): { on: boolean } {
  const g = globalThis as typeof globalThis & { [KEY]?: { on: boolean } };
  if (!g[KEY]) g[KEY] = { on: false };
  return g[KEY];
}

export function strictOn(): boolean {
  return box().on;
}

export function setStrict(on: boolean): void {
  box().on = on;
}

/** What the user is told before an autopilot run while strict mode is on. */
export const STRICT_PAUSE_NOTE =
  "Strict guard mode is on, but during autopilot nobody is here to answer its questions. " +
  "It will be off for this run: the usual guard rules still apply (deleting outside the project, sudo, keys…), " +
  "and every command the model runs is written to the guard log (/guard log). It is back on after the run.";
