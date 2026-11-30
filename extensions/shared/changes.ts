import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * What changed in the project since a point in time — whatever changed it.
 *
 * The gates used to learn about changes only from edit-tool calls, so work done through the
 * shell (`sed -i`, `cat > file`, `rm`, `mv`, a generator script) was invisible: the scenarios
 * gate never ran for it, an expand build with no edit tool looked like no build, and autopilot
 * saw "no progress". A gate takes a `ChangeWindow` when its own list of pending changes is
 * empty and asks it at the end of a run which files differ.
 *
 * With git: the files `git status` lists, compared with what it listed at the start (a file
 * that was already changed then counts only if it changed again), plus files changed by
 * commits made since. Without git: a walk of the folder, comparing size and modification
 * time. Deleted and renamed files are changes too. Past a size where neither is cheap, the
 * answer is "cannot tell" and the gates keep to what the edit tools reported.
 *
 * Only the model's own work counts: a window looks only once the model has run a shell
 * command since it opened. Files a dev server, a log, a test run or the user in their editor
 * changed meanwhile are not the model's change, and must not wake a gate.
 */

export interface ProjectState {
  /** Commit the working tree was on (empty when there is no repository or no commit). */
  head: string;
  /** Changed or untracked paths (repo-root relative, posix) → signature. Without git: every file. */
  files: Map<string, string>;
  /** Folder the paths are relative to. */
  root: string;
  git: boolean;
}

const MAX_WALK_ENTRIES = 20000;
const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "build", ".pytest_cache", ".mypy_cache", ".ruff_cache", "python_embeded", "python_embedded", "bin", "obj", "coverage", ".next", "out", "target", ".dart_tool"]);
const GONE = "gone";

function git(cwd: string, args: string[]): string | null {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true, timeout: 15000, maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

function signature(abs: string): string {
  try {
    const st = fs.statSync(abs);
    return st.isFile() ? `${st.size}:${Math.round(st.mtimeMs)}` : GONE;
  } catch {
    return GONE;
  }
}

function walk(root: string): Map<string, string> | null {
  const files = new Map<string, string>();
  const stack = [root];
  let seen = 0;
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (++seen > MAX_WALK_ENTRIES) return null;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        // .pi is walked: scenario specs live there. Other dot-folders are tooling.
        if (!SKIP_DIRS.has(e.name) && (!e.name.startsWith(".") || e.name === ".pi")) stack.push(abs);
      } else if (e.isFile()) {
        files.set(path.relative(root, abs).split(path.sep).join("/"), signature(abs));
      }
    }
  }
  return files;
}

/** The project as it is now; null when it is too big to tell without git. */
export function readProjectState(cwd: string): ProjectState | null {
  const top = git(cwd, ["rev-parse", "--show-toplevel"])?.trim();
  if (top) {
    const root = path.resolve(top);
    const status = git(root, ["status", "--porcelain", "-z", "--untracked-files=all"]);
    if (status !== null) {
      const files = new Map<string, string>();
      const entries = status.split("\0");
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i]!;
        if (e.length <= 3) continue;
        const rel = e.slice(3);
        files.set(rel, signature(path.join(root, rel)));
        // A rename lists the old path as the next entry: it is gone now.
        if (e[0] === "R" || e[0] === "C") {
          const from = entries[++i];
          if (from && e[0] === "R") files.set(from, GONE);
        }
      }
      return { head: git(root, ["rev-parse", "--verify", "--quiet", "HEAD"])?.trim() ?? "", files, root, git: true };
    }
  }
  const files = walk(path.resolve(cwd));
  return files ? { head: "", files, root: path.resolve(cwd), git: false } : null;
}

/** Absolute paths that differ between two states of the same project. */
export function diffStates(before: ProjectState, now: ProjectState): string[] {
  if (before.root !== now.root || before.git !== now.git) return [];
  const changed = new Set<string>();
  if (now.git) {
    for (const [rel, sig] of now.files) {
      const was = before.files.get(rel);
      // Not listed before: it was clean (or absent) then. Listed: it must have changed again.
      if (was === undefined || was !== sig) changed.add(rel);
    }
    // Changed before, not listed now: put back as it was in the last commit, or committed.
    for (const [rel, was] of before.files) {
      if (!now.files.has(rel) && was !== signature(path.join(now.root, rel))) changed.add(rel);
    }
    // Work committed since (an autopilot checkpoint, the model's own commit) left `git status`.
    if (before.head && now.head && before.head !== now.head) {
      const out = git(now.root, ["diff", "--name-only", "-z", before.head, now.head]);
      for (const rel of (out ?? "").split("\0").filter(Boolean)) {
        const was = before.files.get(rel);
        // Changed before the window opened and only committed since: not a new change.
        if (was === undefined || was !== signature(path.join(now.root, rel))) changed.add(rel);
      }
    }
  } else {
    for (const [rel, sig] of now.files) if (before.files.get(rel) !== sig) changed.add(rel);
    for (const rel of before.files.keys()) if (!now.files.has(rel)) changed.add(rel);
  }
  return [...changed].map((rel) => path.join(now.root, rel));
}

// Several gates ask in the same moment (every extension has a before_agent_start handler):
// one `git status` serves them all.
const KEY = Symbol.for("pi-client.project-state");
const TTL_MS = 800;
type Cached = { at: number; state: ProjectState | null };

function cachedState(cwd: string): ProjectState | null {
  const g = globalThis as typeof globalThis & { [KEY]?: Map<string, Cached> };
  if (!g[KEY]) g[KEY] = new Map();
  const key = path.resolve(cwd);
  const hit = g[KEY].get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.state;
  return freshState(cwd);
}

/** Read the project now, and let the gates asking in the same moment share the answer. */
function freshState(cwd: string): ProjectState | null {
  const g = globalThis as typeof globalThis & { [KEY]?: Map<string, Cached> };
  if (!g[KEY]) g[KEY] = new Map();
  const state = readProjectState(cwd);
  g[KEY].set(path.resolve(cwd), { at: Date.now(), state });
  return state;
}

// Shell commands the model has run, shared by every extension (each one watches; ids dedupe).
const SHELL_TOOLS = new Set(["bash", "powershell"]);
const RUNS = Symbol.for("pi-client.shell-runs");
type Runs = { ids: Set<string>; count: number };

function shellRuns(): Runs {
  const g = globalThis as typeof globalThis & { [RUNS]?: Runs };
  if (!g[RUNS]) g[RUNS] = { ids: new Set(), count: 0 };
  return g[RUNS];
}

/** Record that the model ran a shell command (the id keeps one call from counting twice). */
export function noteShellRun(id?: string): void {
  const runs = shellRuns();
  if (id) {
    if (runs.ids.has(id)) return;
    runs.ids.add(id);
    if (runs.ids.size > 1000) runs.ids.clear();
  }
  runs.count++;
}

/** Count the model's shell commands, so a ChangeWindow knows whether it has anything to look for. */
export function watchShellRuns(pi: ExtensionAPI): void {
  pi.on("tool_call", async (event) => {
    if (SHELL_TOOLS.has(event.toolName)) noteShellRun((event as { toolCallId?: string }).toolCallId);
  });
}

/** Lock files change with every install and say nothing a gate checks. */
const LOCK_FILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|poetry\.lock|uv\.lock|Pipfile\.lock|Cargo\.lock|composer\.lock|Gemfile\.lock|pubspec\.lock|go\.sum)$/i;

/**
 * One gate's view of "since my pending changes were last settled". Paths come back relative
 * to the folder Pi runs in (posix), like the paths edit tools report; files outside it are
 * left out.
 */
export class ChangeWindow {
  private base: ProjectState | null = null;
  private cwd = "";
  private runsAtBase = 0;

  /** Open the window now if it is not open. */
  start(cwd: string): void {
    this.cwd = cwd;
    if (!this.base) {
      this.base = cachedState(cwd);
      this.runsAtBase = shellRuns().count;
    }
  }

  /** Open it again from now: what changed before this moment is settled (or is not the model's). */
  restart(cwd: string = this.cwd): void {
    if (!cwd) return;
    this.cwd = cwd;
    this.base = cachedState(cwd);
    this.runsAtBase = shellRuns().count;
  }

  /**
   * Files changed since the window opened. `[]` when nothing did, when it cannot be told, or
   * when the model ran no shell command since (edit tools report their own files).
   */
  changed(): string[] {
    if (!this.base || !this.cwd) return [];
    const now = freshState(this.cwd);
    if (shellRuns().count === this.runsAtBase) {
      // No command from the model: whatever changed so far is someone else's (or already
      // reported by an edit tool). Start from here, so a later command does not claim it.
      if (now) this.base = now;
      return [];
    }
    if (!now) return [];
    // Git names the folder by its real path; the cwd may be spelled another way (a Windows
    // short name like RUNNER~1, a link). Try both before calling a file "outside".
    const roots = [path.resolve(this.cwd)];
    try {
      const real = fs.realpathSync.native(this.cwd);
      if (real !== roots[0]) roots.push(real);
    } catch {
      // the folder is gone: the first spelling will do
    }
    const out: string[] = [];
    for (const abs of diffStates(this.base, now)) {
      const rel = roots.map((r) => path.relative(r, abs)).find((r) => r && !r.startsWith("..") && !path.isAbsolute(r));
      if (!rel) continue;
      const posix = rel.split(path.sep).join("/");
      if (LOCK_FILE.test(posix)) continue;
      out.push(posix);
    }
    return out.sort();
  }
}

/** True for a path inside Pi's own project folder (`.pi/…`), whose files pi-client writes itself. */
export function inPiDir(rel: string): boolean {
  const n = rel.replace(/\\/g, "/");
  return n === ".pi" || n.startsWith(".pi/") || n.includes("/.pi/");
}

/** `found` entries that are not already in `known` under another spelling (relative, absolute, slashes). */
export function newPaths(cwd: string, known: Iterable<string>, found: string[]): string[] {
  const have = new Set([...known].map((f) => path.resolve(cwd, f).toLowerCase()));
  return found.filter((f) => !have.has(path.resolve(cwd, f).toLowerCase()));
}
