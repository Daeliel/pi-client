import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PolishLevel } from "../polish/config";

/**
 * How it looks, called by autopilot (DESIGN.md 7a): polish never runs on its own during a
 * run; when a moment closes, autopilot asks polish for a looks pass at the run's level.
 * Polish registers the runner (each extension loads its own module copy, so it lives on
 * globalThis); autopilot calls it and waits.
 */

export interface LooksRequest {
  /** The moment that just closed (the pass covers the screens changed since the last one). */
  moment: string;
  level: PolishLevel;
}

export interface LooksOutcome {
  /** A pass was queued as the next turn: autopilot waits for it. */
  queued: boolean;
  /** Screens still not polished. */
  raw: string[];
  /** Passes run so far for this request. */
  passes: number;
  /** The pass's message for the model: autopilot sends it (polish does not queue it itself). */
  message?: string | Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
}

type Runner = (ctx: ExtensionContext, req: LooksRequest) => Promise<LooksOutcome>;

const KEY = Symbol.for("pi-client.looks-runner");

export function setLooksRunner(fn: Runner | null): void {
  (globalThis as Record<symbol, Runner | null>)[KEY] = fn;
}

/** null when polish is not loaded. */
export async function runLooks(ctx: ExtensionContext, req: LooksRequest): Promise<LooksOutcome | null> {
  const fn = (globalThis as Record<symbol, Runner | null | undefined>)[KEY];
  return fn ? fn(ctx, req) : null;
}
