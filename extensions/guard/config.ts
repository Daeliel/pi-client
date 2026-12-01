import * as os from "node:os";
import * as path from "node:path";
import { readJsonConfig } from "../shared/json-config";

/**
 * The guard's settings come only from the user's own file. A project (or a page the model
 * read, through a file the model wrote) must not be able to switch its own guard off.
 */
export interface GuardConfig {
  enabled: boolean;
  /** Ask before commands that cannot be undone: deleting outside the project, sudo, running downloads, wiping disks. */
  commands: boolean;
  /** Ask before reading or printing key files and secret variables. */
  secrets: boolean;
  /** Ask before changing files outside the project. */
  outsideEdits: boolean;
  /** Label web text as untrusted, and after it ask before network commands. */
  web: boolean;
  /** Strict mode from the start of every session: ask before any shell command that can change something. */
  strict: boolean;
  /** Write what the guard did to the project's .pi/guard-log.jsonl (/guard log). */
  log: boolean;
}

export const DEFAULT_CONFIG: GuardConfig = {
  enabled: true,
  commands: true,
  secrets: true,
  outsideEdits: true,
  web: true,
  strict: false,
  log: true,
};

export function userConfigPath(home: string = os.homedir()): string {
  return path.join(home, ".pi", "guard.config.json");
}

export function loadConfig(home: string = os.homedir()): GuardConfig {
  const user = readJsonConfig<GuardConfig>(userConfigPath(home)) ?? {};
  const out = { ...DEFAULT_CONFIG };
  for (const key of Object.keys(DEFAULT_CONFIG) as (keyof GuardConfig)[]) {
    if (typeof user[key] === "boolean") out[key] = user[key];
  }
  return out;
}
