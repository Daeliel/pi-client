import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Worker mode: Pi doing one task for another agent through the pi-worker MCP server
 * (worker/pi-worker.mjs), which sets the PI_WORKER_* variables when it starts Pi.
 *
 * How much a worker may do without asking is the person's choice, saved in their own
 * ~/.pi/worker.config.json (a project cannot change it) and set with /worker mode:
 *   careful     risky things ask the person in a window (the default)
 *   unattended  nobody is asked: what would ask is blocked
 *   yolo        nobody is asked: everything inside the task's own copy is allowed
 * In every mode workers never push, publish, use admin rights, touch disks or run a download.
 * "Always allow for this worker" answers are remembered per worker in the same file.
 */

export type WorkerMode = "careful" | "unattended" | "yolo";
export const WORKER_MODES: WorkerMode[] = ["careful", "unattended", "yolo"];

export interface WorkerConfig {
  mode?: WorkerMode;
  /** A worker's own mode, by name ("pi", "claude"). */
  workers?: Record<string, WorkerMode>;
  /** What the person allowed for good, per worker. */
  always?: Record<string, string[]>;
  [other: string]: unknown;
}

const isMode = (m: unknown): m is WorkerMode => typeof m === "string" && (WORKER_MODES as string[]).includes(m);

/** The task id when Pi runs as a worker, else undefined. */
export function workerTask(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.PI_WORKER_TASK || undefined;
}

/** Which worker this is ("pi" unless the server says otherwise). */
export function workerName(env: NodeJS.ProcessEnv = process.env): string {
  return env.PI_WORKER_NAME || "pi";
}

/** The mode of this worker task, as the server passed it; careful when unsure. */
export function workerMode(env: NodeJS.ProcessEnv = process.env): WorkerMode {
  return workerTask(env) && isMode(env.PI_WORKER_MODE) ? env.PI_WORKER_MODE : "careful";
}

/** Nobody is there to ask (unattended or yolo). */
export function workerNobodyAsked(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(workerTask(env)) && workerMode(env) !== "careful";
}

export function workerConfigPath(home: string = os.homedir()): string {
  return path.join(home, ".pi", "worker.config.json");
}

export function readWorkerConfig(home: string = os.homedir()): WorkerConfig {
  try {
    const parsed = JSON.parse(fs.readFileSync(workerConfigPath(home), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as WorkerConfig) : {};
  } catch {
    return {};
  }
}

function writeWorkerConfig(config: WorkerConfig, home: string): void {
  const file = workerConfigPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
}

/** The mode a worker runs in: its own, else the default, else careful. */
export function modeFor(worker: string, home: string = os.homedir()): WorkerMode {
  const c = readWorkerConfig(home);
  const own = c.workers?.[worker];
  return isMode(own) ? own : isMode(c.mode) ? c.mode : "careful";
}

/** Set the default mode, or one worker's own. */
export function setMode(mode: WorkerMode, worker?: string, home: string = os.homedir()): void {
  const c = readWorkerConfig(home);
  if (worker) c.workers = { ...(c.workers ?? {}), [worker]: mode };
  else c.mode = mode;
  writeWorkerConfig(c, home);
}

/** Drop a worker's own mode, so it follows the default again. */
export function clearMode(worker: string, home: string = os.homedir()): void {
  const c = readWorkerConfig(home);
  if (!c.workers?.[worker]) return;
  delete c.workers[worker];
  writeWorkerConfig(c, home);
}

export function alwaysFor(worker: string, home: string = os.homedir()): Set<string> {
  const list = readWorkerConfig(home).always?.[worker];
  return new Set(Array.isArray(list) ? list.filter((k) => typeof k === "string") : []);
}

export function rememberAlways(worker: string, keys: string[], home: string = os.homedir()): void {
  const c = readWorkerConfig(home);
  const mine = new Set([...(c.always?.[worker] ?? []), ...keys]);
  c.always = { ...(c.always ?? {}), [worker]: [...mine].sort() };
  writeWorkerConfig(c, home);
}

export function forgetAlways(worker: string, home: string = os.homedir()): number {
  const c = readWorkerConfig(home);
  const n = c.always?.[worker]?.length ?? 0;
  if (!n) return 0;
  delete c.always![worker];
  writeWorkerConfig(c, home);
  return n;
}
