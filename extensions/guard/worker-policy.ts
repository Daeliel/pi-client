import type { Finding } from "./rules";
import type { WorkerMode } from "../shared/worker-mode";

/**
 * What the guard does with a finding in a worker task (worker/pi-worker.mjs). The task works
 * in its own git worktree and nothing is merged without the person, so the question is only
 * whether an action can reach past that copy.
 *
 *   hard findings (admin, disks, running a download, push, publish)   block in every mode
 *   yolo      inside the copy: allow · reaching outside it: block
 *   careful   remembered "always": allow · else ask the person
 *   unattended remembered "always": allow · else block
 */
export type WorkerDecision = "allow" | "ask" | "block";

/** What "Always allow for this worker" remembers: the kind of action, not the one command. */
export function rememberKey(f: Finding): string {
  return `${f.kind}:${f.what.replace(/\s*\([^)]*\)\s*$/, "")}`;
}

export function workerDecision(f: Finding, mode: WorkerMode, always: ReadonlySet<string>): WorkerDecision {
  if (f.hard) return "block";
  if (mode === "yolo") {
    // Strict-mode questions and network use after web pages stay inside the copy; the
    // whole-project delete is the copy itself. Outside files and secrets are not.
    if (f.kind === "strict" || f.kind === "web" || f.inside) return "allow";
    return "block";
  }
  if (always.has(rememberKey(f))) return "allow";
  // Strict mode needs someone to answer; with nobody there its commands run and are logged.
  if (mode === "unattended") return f.kind === "strict" ? "allow" : "block";
  return "ask";
}
