import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CONFIG_DIR_NAME, foundationConfigPaths } from "../shared/config-paths";
import { readJsonConfig, writeFileAtomic } from "../shared/json-config";

/**
 * Playtest as the default. Someone who keeps turning playtest on is offered, once, to start
 * every session in it: in this project or in all of them. `/playtest default on|off` changes
 * it later. The default lives in playtest.config.json (user: ~/.pi, project: <cwd>/.pi; the
 * project wins); what Pi noticed lives in ~/.pi/playtest.state.json.
 */

export interface PlaytestConfig {
  /** Start every session in playtest mode. */
  defaultOn: boolean;
}

/** Sessions with /playtest on before Pi offers to make it the default. */
export const OFFER_AFTER = 3;

const CONFIG_FILE = "playtest.config.json";

export function loadPlaytestConfig(cwd: string): PlaytestConfig {
  let out: PlaytestConfig = { defaultOn: false };
  for (const file of foundationConfigPaths(cwd, CONFIG_FILE)) {
    const o = readJsonConfig<PlaytestConfig>(file);
    if (o && typeof o.defaultOn === "boolean") out = { ...out, defaultOn: o.defaultOn };
  }
  return out;
}

export type Scope = "project" | "all";

export function defaultPath(cwd: string, scope: Scope): string {
  return scope === "project" ? path.join(cwd, CONFIG_DIR_NAME, CONFIG_FILE) : path.join(os.homedir(), CONFIG_DIR_NAME, CONFIG_FILE);
}

/** Save the default; returns the file it went to. */
export function saveDefault(cwd: string, scope: Scope, on: boolean): string {
  const file = defaultPath(cwd, scope);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const existing = readJsonConfig<Record<string, unknown>>(file) ?? {};
  writeFileAtomic(file, `${JSON.stringify({ ...existing, defaultOn: on }, null, 2)}\n`);
  return file;
}

interface NoticeState {
  /** Sessions (ids) in which the user turned playtest on, most recent last. */
  sessions: string[];
  /** The offer was answered for good: made the default, or "don't ask again". */
  settled: boolean;
}

function statePath(): string {
  return path.join(os.homedir(), CONFIG_DIR_NAME, "playtest.state.json");
}

function readState(): NoticeState {
  const s = readJsonConfig<Partial<NoticeState>>(statePath()) ?? {};
  return { sessions: Array.isArray(s.sessions) ? s.sessions.filter((x) => typeof x === "string") : [], settled: s.settled === true };
}

function writeState(s: NoticeState): void {
  try {
    fs.mkdirSync(path.dirname(statePath()), { recursive: true });
    writeFileAtomic(statePath(), `${JSON.stringify(s, null, 2)}\n`);
  } catch {
    // Noticing a habit is a nicety: never fail the command over it.
  }
}

/** The user turned playtest on in this session. True when it is time to offer the default. */
export function notePlaytestOn(sessionId: string, cwd: string): boolean {
  const s = readState();
  if (s.settled || loadPlaytestConfig(cwd).defaultOn) return false;
  if (!s.sessions.includes(sessionId)) s.sessions = [...s.sessions, sessionId].slice(-10);
  writeState(s);
  return s.sessions.length >= OFFER_AFTER;
}

/** "Not now": count again from zero. "Made it the default" or "don't ask again": never again. */
export function answerOffer(settled: boolean): void {
  writeState({ sessions: [], settled });
}
