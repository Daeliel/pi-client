import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG_DIR_NAME } from "../shared/config-paths";

/**
 * The guard's decision log: one JSON line per thing the guard did, in the project
 * (`.pi/guard-log.jsonl`). For a post-mortem of a long run, and for seeing why a step went
 * the way it did. Keys and tokens in commands are masked before anything is written.
 */

export type Outcome =
  | "allowed-once"
  | "allowed-session"
  | "allowed-earlier"
  | "allowed-always"
  | "allowed-yolo"
  | "blocked-by-user"
  | "blocked-for-workers"
  | "blocked-unattended"
  | "ran-unattended"
  | "web-labelled"
  | "guard-off"
  | "guard-on"
  | "strict-on"
  | "strict-off";

export interface LogEntry {
  /** ISO time. */
  t: string;
  outcome: Outcome;
  /** The tool the model called (empty for the user's own /guard commands). */
  tool: string;
  /** What the guard saw: the command, the file, the page (masked, cut short). */
  detail: string;
  /** What it would do, in the guard's words: "delete C:\Users (outside the project)". */
  what: string[];
}

const MAX_BYTES = 512 * 1024;
const MAX_DETAIL = 300;

export function logPath(cwd: string): string {
  return path.join(cwd, CONFIG_DIR_NAME, "guard-log.jsonl");
}

const SECRET_WORD = "(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)";

/** Hide what looks like a key, token or password, so the log does not become a leak itself. */
export function mask(text: string): string {
  return text
    .replace(new RegExp(`(\\w*${SECRET_WORD}\\w*\\s*[=:]\\s*)("[^"]*"|'[^']*'|[^\\s;&|]+)`, "gi"), "$1***")
    .replace(/(Authorization:\s*)(Bearer\s+|Basic\s+|Token\s+)?[^\s"']+/gi, "$1$2***")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g, "$1***")
    .replace(/\b(sk|pk|rk|ghp|gho|ghs|ghu|github_pat|glpat|xox[abpr]|hf|AKIA|AIza)[-_A-Za-z0-9]{12,}/g, "***")
    .replace(/(--?(?:password|token|api-key|apikey|key|secret)[= ]\s*)("[^"]*"|'[^']*'|\S+)/gi, "$1***")
    .replace(/\b(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{32,}\b/g, "***");
}

export function appendLog(cwd: string, entry: Omit<LogEntry, "t">): void {
  const file = logPath(cwd);
  const detail = mask(entry.detail.replace(/\s+/g, " ").trim());
  const line: LogEntry = {
    t: new Date().toISOString(),
    outcome: entry.outcome,
    tool: entry.tool,
    detail: detail.length > MAX_DETAIL ? `${detail.slice(0, MAX_DETAIL)}…` : detail,
    what: entry.what.map(mask),
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(line)}\n`, "utf8");
    if (fs.statSync(file).size > MAX_BYTES) {
      // Keep the newer half: a post-mortem wants the end of the story.
      const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
      fs.writeFileSync(file, `${lines.slice(Math.floor(lines.length / 2)).join("\n")}\n`, "utf8");
    }
  } catch {
    // A log that cannot be written must not stop the guard.
  }
}

export function readLog(cwd: string, last = 20): LogEntry[] {
  try {
    const lines = fs.readFileSync(logPath(cwd), "utf8").split("\n").filter(Boolean);
    const out: LogEntry[] = [];
    for (const l of lines.slice(-last)) {
      try {
        out.push(JSON.parse(l) as LogEntry);
      } catch {
        // a broken line (a crash mid-write) is skipped
      }
    }
    return out;
  } catch {
    return [];
  }
}

const OUTCOME_TEXT: Record<Outcome, string> = {
  "allowed-once": "allowed once (you)",
  "allowed-session": "allowed for the session (you)",
  "allowed-earlier": "allowed (earlier this session)",
  "allowed-always": "allowed (you said always, for this worker)",
  "allowed-yolo": "allowed (worker in yolo mode, inside its task copy)",
  "blocked-by-user": "blocked (you)",
  "blocked-for-workers": "blocked (never allowed for workers)",
  "blocked-unattended": "blocked (nobody to ask)",
  "ran-unattended": "ran (strict paused: nobody to ask)",
  "web-labelled": "web text labelled untrusted",
  "guard-off": "guard off for the session",
  "guard-on": "guard on",
  "strict-on": "strict mode on",
  "strict-off": "strict mode off",
};

export function formatEntry(e: LogEntry): string {
  const d = new Date(e.t);
  const time = Number.isNaN(d.getTime()) ? e.t : `${d.toLocaleDateString()} ${d.toTimeString().slice(0, 5)}`;
  const parts = [`${time}  ${OUTCOME_TEXT[e.outcome] ?? e.outcome}`];
  if (e.what.length) parts.push(e.what.join("; "));
  if (e.detail) parts.push(`${e.tool ? `${e.tool}: ` : ""}${e.detail.length > 120 ? `${e.detail.slice(0, 120)}…` : e.detail}`);
  return parts.join("  ·  ");
}
