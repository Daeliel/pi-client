/**
 * Pi's footer joins extension statuses with a single space, in key order, so
 * "effort: Standard" and "polish: standard (auto)" run together. Each pi-client status goes
 * through here instead: every part after the first gets a "· " in front.
 */

interface StatusUi {
  setStatus(key: string, text: string | undefined): void;
}

const STORE = Symbol.for("pi-client.status-line");
type Store = Map<string, string>;

function store(): Store {
  const g = globalThis as { [STORE]?: Store };
  return (g[STORE] ??= new Map());
}

/** The text each key shows, given every part that is set now. */
export function separated(parts: ReadonlyMap<string, string>): Map<string, string> {
  const keys = [...parts.keys()].sort((a, b) => a.localeCompare(b));
  return new Map(keys.map((k, i) => [k, i === 0 ? parts.get(k)! : `· ${parts.get(k)!}`]));
}

/** Set (or clear, with undefined) one part of the status line. */
export function setStatusPart(ui: StatusUi, key: string, text: string | undefined): void {
  const parts = store();
  if (text) parts.set(key, text);
  else parts.delete(key);
  if (!text) ui.setStatus(key, undefined);
  for (const [k, shown] of separated(parts)) ui.setStatus(k, shown);
}
