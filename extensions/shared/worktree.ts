import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * A task's own copy of a git project: a worktree on branch <prefix>/task-<id>, next to the
 * project in <name>.<suffix>/<id>. Nothing is merged; the diff runs from the commit the task
 * started at, so the task's own commits are in it. (worker/pi-worker.mjs has the same in plain JS.)
 */

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export interface Worktree {
  root: string;
  place: string;
  branch: string;
  base: string;
  /** Uncommitted changes in the project when the task started (the task does not see them). */
  dirty: number;
}

export function makeWorktree(repo: string, id: string, opts: { prefix: string; suffix: string }): Worktree {
  let root: string;
  try {
    root = git(repo, ["rev-parse", "--show-toplevel"]);
  } catch {
    throw new Error(`${repo} is not inside a git repository. Each task gets its own git worktree, so the project needs git (git init, one commit).`);
  }
  let base: string;
  try {
    base = git(root, ["rev-parse", "HEAD"]);
  } catch {
    throw new Error(`${root} has no commit yet. Make one first: a worktree starts from a commit.`);
  }
  const place = path.join(path.dirname(path.resolve(root)), `${path.basename(root)}.${opts.suffix}`, id);
  const branch = `${opts.prefix}/task-${id}`;
  fs.mkdirSync(path.dirname(place), { recursive: true });
  git(root, ["worktree", "add", "-b", branch, place, base]);
  const dirty = git(root, ["status", "--porcelain"]).split("\n").filter(Boolean).length;
  return { root: path.resolve(root), place, branch, base, dirty };
}

/** Records of the run, not part of the work. */
const NOT_WORK = [":(exclude).pi/guard-log.jsonl"];

export function worktreeDiff(place: string, base: string): { stat: string; diff: string; commits: number; error?: string } {
  try {
    git(place, ["add", "-A", "--intent-to-add"]);
    const stat = git(place, ["diff", base, "--stat", "--", ".", ...NOT_WORK]);
    const diff = git(place, ["diff", base, "--", ".", ...NOT_WORK]);
    const commits = Number(git(place, ["rev-list", "--count", `${base}..HEAD`])) || 0;
    return { stat, diff, commits };
  } catch (e) {
    return { stat: "", diff: "", commits: 0, error: e instanceof Error ? e.message : String(e) };
  }
}
