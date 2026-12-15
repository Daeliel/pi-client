/**
 * A default time limit for shell commands. Pi's bash and powershell tools take `timeout`
 * (seconds) but have none by default, so a single stuck command — `find /` walking every drive,
 * a dev server started in the foreground — hangs the session until someone presses Esc. The
 * anti-loop checks never see it: it is one call, not a repeat. When the model gives no timeout,
 * one is filled in; when it is hit, the model is told why and what to do instead.
 */

export const SHELL_TOOLS = new Set(["bash", "powershell"]);

/** Fill in `timeout` when the model gave none. True when it was filled in. */
export function applyShellLimit(toolName: string, input: unknown, seconds: number): boolean {
  if (seconds <= 0 || !SHELL_TOOLS.has(toolName) || !input || typeof input !== "object") return false;
  const args = input as { timeout?: unknown };
  if (typeof args.timeout === "number" && args.timeout > 0) return false;
  args.timeout = seconds;
  return true;
}

export function looksTimedOut(text: string): boolean {
  return /timed out after \d+/i.test(text);
}

export function shellLimitNote(seconds: number): string {
  const time = seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`;
  return (
    `\n\n[pi-client] This command was stopped by the default time limit (${time}; Pi itself has none). ` +
    "If it really needs longer (a big install or build), run it again with timeout set in seconds. " +
    "If it is a search, narrow it to the project folder instead of a whole drive. A server or watcher that never ends must run in the background, not in the foreground."
  );
}
