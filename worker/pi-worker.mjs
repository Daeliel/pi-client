#!/usr/bin/env node
// pi-worker: an MCP server that lets another agent (Claude Code, Codex, a planner) give Pi tasks.
//
//   claude mcp add pi-worker -- node <path>/worker/pi-worker.mjs
//
// Each task gets its own git worktree and branch (pi/task-<id>) and its own `pi --mode rpc`.
// Nothing is merged or committed: the result gives a summary and the diff, and the owner or the
// person decides what to keep.
//
// Who answers what:
// - Questions Pi marks for the task owner (ask_task_owner) wait for the agent's `answer`.
// - Every other dialog, the guard's permission questions above all, opens a window on this
//   computer for the person. The agent only sees "waiting for a person"; it has no tool to answer.
//
// Modes (the person types /worker mode careful|unattended|yolo in Pi; saved in ~/.pi/worker.config.json,
// read at every task start; the agent has no tool for it). Unattended and yolo: nobody is asked. The
// guard decides from the mode, permission dialogs are declined, Pi's other questions go to the agent,
// and the result lists everything that was blocked.
//
// Plain Node, no dependencies: other agents start it with `node`, outside Pi.

import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { askPerson } from "./person-dialog.mjs";

export const VERSION = "0.1.0";
const WORKER_ENTRY = "pi-client.worker";
const APP_ENTRY = "pi-client.app";
const MAX_DIFF = 120_000;
const MAX_WAIT_SEC = 50;

// ---------------------------------------------------------------------------------------------
// JSONL: split on LF only (readline also splits on U+2028/U+2029, which are valid inside JSON).

export function lineSplitter(onLine) {
  let buf = "";
  return (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (line.trim()) onLine(line);
    }
  };
}

/** The person's own setting, written by /worker mode in Pi (extensions/shared/worker-mode.ts). Read at every task start. */
export function workerConfigPath(home = os.homedir()) {
  return path.join(home, ".pi", "worker.config.json");
}

export const WORKER_NAME = "pi";
const MODES = ["careful", "unattended", "yolo"];

/** This worker's own mode, else the default, else careful. */
export function readMode(name = WORKER_NAME, home = os.homedir()) {
  try {
    const c = JSON.parse(fs.readFileSync(workerConfigPath(home), "utf8"));
    const own = c?.workers?.[name];
    return MODES.includes(own) ? own : MODES.includes(c?.mode) ? c.mode : "careful";
  } catch {
    return "careful";
  }
}

// ---------------------------------------------------------------------------------------------
// Git

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function worktreePlace(repoRoot, id, base = process.env.PI_WORKER_DIR) {
  const dir = base ? path.resolve(base) : path.join(path.dirname(repoRoot), `${path.basename(repoRoot)}.pi-tasks`);
  return path.join(dir, id);
}

export function makeWorktree(repo, id) {
  let root;
  try {
    root = git(repo, ["rev-parse", "--show-toplevel"]);
  } catch {
    throw new Error(`${repo} is not inside a git repository. pi-worker gives every task its own git worktree, so the project needs git (git init, one commit).`);
  }
  try {
    git(root, ["rev-parse", "--verify", "HEAD"]);
  } catch {
    throw new Error(`${root} has no commit yet. Make one first: a worktree starts from a commit.`);
  }
  const place = worktreePlace(path.resolve(root), id);
  const branch = `pi/task-${id}`;
  fs.mkdirSync(path.dirname(place), { recursive: true });
  const base = git(root, ["rev-parse", "HEAD"]);
  git(root, ["worktree", "add", "-b", branch, place, base]);
  const dirty = git(root, ["status", "--porcelain"]).split("\n").filter(Boolean).length;
  return { root: path.resolve(root), place, branch, base, dirty };
}

/** The guard's own log: a record of the run, not part of the work. */
const NOT_WORK = [":(exclude).pi/guard-log.jsonl"];

/**
 * Everything the task changed since it started, new files and Pi's own commits included,
 * without touching the index of the repo.
 */
function taskDiff(place, base = "HEAD") {
  try {
    git(place, ["add", "-A", "--intent-to-add"]);
    const stat = git(place, ["diff", base, "--stat", "--", ".", ...NOT_WORK]);
    const diff = git(place, ["diff", base, "--", ".", ...NOT_WORK]);
    const commits = base === "HEAD" ? 0 : Number(git(place, ["rev-list", "--count", `${base}..HEAD`])) || 0;
    return { stat, diff, commits };
  } catch (e) {
    return { stat: "", diff: "", error: String(e.message ?? e) };
  }
}

// ---------------------------------------------------------------------------------------------
// What a finished task amounts to.

/**
 * done only when the model reported done, no check gave up, no check was still asking for a fix
 * when the run ended, and anti-loop did not stop it. Anything else is failed or needs a person.
 */
export function judge(t) {
  const report = t.report;
  const reasons = [];
  if (t.exitedEarly) reasons.push(`Pi stopped unexpectedly: ${t.exitedEarly}`);
  if (t.hardStop) reasons.push("anti-loop stopped Pi: it was going in circles");
  if (t.gaveUp.length) reasons.push(...t.gaveUp.map((g) => `a check gave up: ${g}`));
  if (t.lastRunGate) reasons.push(`the ${t.lastRunGate} check still wanted a fix when Pi stopped`);
  if (t.stopped) reasons.push("stopped by the owner");
  if (!report) reasons.push("Pi ended without reporting a result");
  if (report?.status === "failed") reasons.push("Pi reported that it could not finish");
  const status = reasons.length === 0 ? "done" : report?.status === "failed" || t.gaveUp.length || t.hardStop || t.exitedEarly ? "failed" : "needs_person";
  return { status, reasons };
}

function gateSummary(t) {
  const lanes = Object.entries(t.gateCounts);
  const found = lanes.length ? lanes.map(([l, n]) => `${l} sent Pi back to fix things ${n}×`).join("; ") : "no check sent Pi back";
  return `${found}. ${t.gaveUp.length ? "Gave up: " + t.gaveUp.join(" | ") : t.lastRunGate ? `Still open: ${t.lastRunGate}.` : "None was left open at the end."}`;
}

// ---------------------------------------------------------------------------------------------
// One task: a worktree and a `pi --mode rpc` working in it.

const tasks = new Map();

function piCommand(model) {
  const pi = process.env.PI_WORKER_PI || "pi";
  if (model && !/^[\w.:@/-]+$/.test(model)) throw new Error(`Not a model name: ${model}`);
  const args = ["--mode", "rpc", ...(model ? ["--model", model] : [])];
  return { pi, args };
}

function spawnPi(place, id, model, mode) {
  const { pi, args } = piCommand(model);
  // The mode comes from the person's setting only, never from this server's own environment.
  const env = { ...process.env, PI_WORKER_TASK: id, PI_WORKER_NAME: WORKER_NAME, PI_WORKER_MODE: mode };
  if (pi.endsWith(".mjs") || pi.endsWith(".js")) return spawn(process.execPath, [pi, ...args], { cwd: place, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  // pi is pi.cmd on Windows: it runs through the shell. The arguments are fixed or checked above.
  return spawn(pi, args, { cwd: place, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: process.platform === "win32" });
}

export function startTask({ task, repo, model }, deps = { spawnPi, makeWorktree, askPerson }) {
  if (!task?.trim()) throw new Error("task is empty.");
  if (!repo?.trim()) throw new Error("repo is empty: give the project folder.");
  const id = randomBytes(3).toString("hex");
  const wt = deps.makeWorktree(path.resolve(repo), id);
  const t = {
    id, task, model, ...wt, mode: deps.mode ?? readMode(), blocked: [],
    state: "starting", startedAt: Date.now(), now: "", log: [],
    report: null, gateCounts: {}, gaveUp: [], lastRunGate: null, hardStop: false,
    exitedEarly: "", stopped: false, finished: false, lastText: "",
    asks: new Map(), ownerQuestion: null, personQuestion: null, waiters: new Set(),
    child: null, nextCmd: 1,
  };
  /** Nobody is asked anything (unattended or yolo). */
  t.unattended = t.mode !== "careful";
  tasks.set(id, t);
  const child = deps.spawnPi(t.place, id, model, t.mode);
  t.child = child;
  const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
  t.send = send;
  let stderr = "";
  child.stderr.on("data", (d) => (stderr = (stderr + d.toString()).slice(-4000)));
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", lineSplitter((line) => {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      return;
    }
    onRecord(t, rec, deps);
  }));
  child.on("error", (e) => finish(t, `could not start Pi (${e.message}). Set PI_WORKER_PI to the pi command if it is not on PATH.`));
  child.on("exit", (code) => {
    if (!t.finished) finish(t, `Pi exited (code ${code})${stderr.trim() ? `: ${stderr.trim().split("\n").slice(-3).join(" ")}` : ""}`);
  });
  send({ id: "task", type: "prompt", message: taskPrompt(t) });
  t.state = "working";
  return t;
}

function taskPrompt(t) {
  return `${t.task.trim()}\n\n(Task ${t.id} from another agent through pi-worker. Work in this folder. Use ask_task_owner if something only the owner knows decides the work; call report_result when finished.)`;
}

function note(t, text) {
  t.log.push(`${new Date().toISOString().slice(11, 19)} ${text}`);
  if (t.log.length > 40) t.log.shift();
  wake(t);
}

function wake(t) {
  for (const w of t.waiters) w();
  t.waiters.clear();
}

function onRecord(t, rec, deps) {
  switch (rec.type) {
    case "response":
      if (rec.id === "task" && !rec.success) finish(t, `Pi refused the task: ${rec.error}`);
      return;
    case "agent_start":
      t.state = "working";
      t.lastRunGate = null;
      return;
    case "message_end": {
      const m = rec.message;
      if (m?.role === "assistant" && Array.isArray(m.content)) {
        const text = m.content.filter((c) => c?.type === "text").map((c) => c.text).join("\n").trim();
        if (text) t.lastText = text;
      }
      if (m?.customType === "foundation-gate" && typeof m.content === "string" && /NOT done/.test(m.content)) {
        t.gaveUp.push(m.content.split("\n").slice(0, 2).join(" ").slice(0, 300));
      }
      return;
    }
    case "tool_execution_start":
      t.now = `running ${rec.toolName}`;
      return;
    case "entry_appended":
      return onEntry(t, rec.entry);
    case "extension_ui_request":
      return onDialog(t, rec, deps);
    case "agent_settled":
      if (!t.ownerQuestion && !t.personQuestion) finish(t);
      return;
  }
}

function onEntry(t, entry) {
  if (entry?.type !== "custom") return;
  const d = entry.data ?? {};
  if (entry.customType === APP_ENTRY) {
    if (d.kind === "activity" && d.say) t.now = d.say;
    if (d.kind === "ask" && d.dialogTitle) t.asks.set(d.dialogTitle, d);
    if (d.kind === "edge") {
      note(t, `${d.decision === "allowed" ? "allowed" : "blocked"} by ${d.by === "you" ? "the person" : "a rule"}: ${d.say}`);
      if (d.decision === "blocked") t.blocked.push(`${d.by === "you" ? "the person said no" : "nobody was there to approve it"}: ${d.detail || d.say}`.slice(0, 400));
    }
  } else if (entry.customType === WORKER_ENTRY) {
    if (d.kind === "report") {
      t.report = { status: d.status, summary: d.summary, howChecked: d.howChecked };
      note(t, `Pi reported: ${d.status}`);
    }
    if (d.kind === "gate" && d.lane) {
      t.gateCounts[d.lane] = (t.gateCounts[d.lane] ?? 0) + 1;
      t.lastRunGate = d.lane;
      note(t, `${d.lane} check sent Pi back to fix something`);
    }
  } else if (entry.customType === "anti-loop-hard-stop") {
    t.hardStop = true;
    note(t, "anti-loop stopped Pi");
  }
}

/**
 * The routing rule: only questions Pi itself marked for the owner go to the agent; the rest go
 * to the person. Unattended, nobody is asked: permission questions, and dialogs nobody described,
 * are declined; Pi's other questions go to the agent. Permission never goes to the agent.
 */
export function routeDialog(rec, ask, unattended = false) {
  if (!["select", "confirm", "input", "editor"].includes(rec.method)) return "ignore";
  if (ask?.type === "permission") return unattended ? "decline" : "person";
  if (ask?.for === "owner") return "owner";
  if (!unattended) return "person";
  return ask ? "owner" : "decline";
}

/** The owner's text as the reply the dialog expects. A select must name one of its options. */
export function ownerReply(q, text) {
  const s = String(text ?? "").trim();
  if (q.method === "confirm") return { confirmed: /^(y|yes|ok|true|allow|confirm)($|[^a-z])/i.test(s) };
  if (q.method === "select") {
    const pick = (q.options ?? []).find((o) => o.toLowerCase() === s.toLowerCase());
    return pick ? { value: pick } : { cancelled: true };
  }
  return { value: s };
}

function onDialog(t, rec, deps) {
  const ask = rec.title ? t.asks.get(rec.title) : undefined;
  const route = routeDialog(rec, ask, t.unattended);
  if (route === "ignore") {
    if (rec.method === "notify" && rec.message) note(t, `Pi: ${String(rec.message).slice(0, 300)}`);
    return;
  }
  if (route === "decline") {
    t.send({ type: "extension_ui_response", id: rec.id, cancelled: true });
    t.blocked.push(`declined, nobody was there to answer: ${ask?.detail || ask?.say || rec.title || rec.method}`.slice(0, 400));
    note(t, `declined (${t.mode}: nobody to ask): ${ask?.say ?? rec.title}`);
    return;
  }
  if (route === "owner") {
    const options = rec.method === "select" && Array.isArray(rec.options) ? rec.options.map(String) : undefined;
    const lines = [ask.say || rec.title];
    if (rec.message && rec.message !== lines[0]) lines.push(rec.message);
    if (options) lines.push(`Answer with one of: ${options.join(" | ")}`);
    if (rec.method === "confirm") lines.push("Answer yes or no.");
    t.ownerQuestion = { uiId: rec.id, question: lines.join(" — "), method: rec.method, options };
    t.state = "question";
    note(t, `question for the owner: ${ask.say || rec.title}`);
    return;
  }
  const about = ask ? [ask.say, ask.why, ask.detail && ask.detail !== rec.title ? ask.detail : "", ask.risk ? `Risk: ${ask.risk}` : ""].filter(Boolean).join("\n") : "";
  const closeDialog = new AbortController();
  t.personQuestion = { uiId: rec.id, title: rec.title, close: () => closeDialog.abort() };
  t.state = "waiting_for_person";
  note(t, `waiting for a person: ${ask?.say ?? rec.title}`);
  deps
    .askPerson({ method: rec.method, title: rec.title, message: rec.message, options: rec.options, about: `Task ${t.id}: ${t.task.slice(0, 200)}\n\n${about}`, timeoutMs: rec.timeout, signal: closeDialog.signal })
    .then((a) => {
      if (t.finished) return;
      t.personQuestion = null;
      t.state = "working";
      if (a.unavailable) note(t, `could not ask a person (${a.unavailable}); the question was declined`);
      else note(t, `the person answered${a.cancelled ? " (closed the dialog: declined)" : ""}`);
      const { unavailable, ...answer } = a;
      t.send({ type: "extension_ui_response", id: rec.id, ...answer });
    });
}

function finish(t, exitedEarly) {
  if (t.finished) return;
  if (exitedEarly) t.exitedEarly = exitedEarly;
  t.finished = true;
  t.state = "finished";
  t.personQuestion?.close();
  t.endedAt = Date.now();
  const { stat, diff, error, commits } = taskDiff(t.place, t.base);
  t.commits = commits ?? 0;
  t.diffStat = stat;
  t.diff = diff;
  t.diffError = error;
  t.verdict = judge(t);
  note(t, `finished: ${t.verdict.status}`);
  try {
    t.child?.stdin.end();
  } catch {}
}

// ---------------------------------------------------------------------------------------------
// MCP tools

function getTask(id) {
  const t = tasks.get(String(id ?? "").trim());
  if (!t) throw new Error(`No task ${id}. Tasks live as long as this server; their worktrees stay on disk.`);
  return t;
}

const mins = (ms) => `${Math.round(ms / 1000)} s`;

export function statusText(t) {
  const lines = [`Task ${t.id}: ${t.state}${t.finished ? ` (${t.verdict.status})` : ""} · ${t.mode} · ${mins((t.endedAt ?? Date.now()) - t.startedAt)} · ${t.place}`];
  if (t.ownerQuestion) lines.push(`Question for you (answer with the answer tool): ${t.ownerQuestion.question}`);
  if (t.personQuestion) lines.push(`Waiting for a person to answer a dialog on their computer ("${t.personQuestion.title}"). You cannot answer it; wait, or tell the person.`);
  if (t.now && !t.finished) lines.push(`Now: ${t.now}`);
  if (t.log.length) lines.push("Recent:", ...t.log.slice(-8).map((l) => `  ${l}`));
  if (t.finished) lines.push("Finished: get the result with task_result.");
  return lines.join("\n");
}

export function resultText(t, includeDiff = true) {
  if (!t.finished) return `${statusText(t)}\n\nNot finished yet.`;
  const v = t.verdict;
  const out = [
    `Task ${t.id}: ${v.status.toUpperCase()}`,
    ...(v.reasons.length ? ["Why not done:", ...v.reasons.map((r) => `  - ${r}`)] : []),
    "",
    `Pi's report: ${t.report ? `${t.report.status}\n${t.report.summary}\nHow it checked: ${t.report.howChecked}` : "(none)"}`,
    ...(!t.report && t.lastText ? [`Pi's last words: ${t.lastText.slice(0, 1500)}`] : []),
    "",
    `Checks: ${gateSummary(t)}`,
    ...(t.blocked.length ? ["", `Blocked${t.unattended ? ` (${t.mode} mode: nobody was asked)` : ""}:`, ...t.blocked.map((b) => `  - ${b}`)] : []),
    "",
    `Worktree: ${t.place} (branch ${t.branch}, from ${t.root}). ${t.commits ? `Pi made ${t.commits} commit(s) on that branch; nothing is merged.` : "Nothing is committed or merged."}`,
    `Changes:\n${t.diffStat || "(none)"}`,
  ];
  if (t.dirty) out.push(`Note: the repo had ${t.dirty} uncommitted change(s) when the task started; the task did not see them.`);
  if (includeDiff) {
    if (t.diffError) out.push(`Diff could not be read: ${t.diffError}`);
    else if (t.diff) out.push("", "Diff:", t.diff.length > MAX_DIFF ? `${t.diff.slice(0, MAX_DIFF)}\n… cut at ${MAX_DIFF} characters; the rest: git -C "${t.place}" diff ${t.base ?? "HEAD"}` : t.diff);
  }
  return out.join("\n");
}

function waitForChange(t, seconds) {
  const sec = Math.min(Math.max(Number(seconds) || 0, 0), MAX_WAIT_SEC);
  if (!sec || t.finished || t.ownerQuestion) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      t.waiters.delete(done);
      resolve();
    };
    const timer = setTimeout(done, sec * 1000);
    t.waiters.add(done);
  });
}

export const TOOLS = [
  {
    name: "start_task",
    description:
      "Give Pi (a coding agent with its own checks: tests, specs, loop guards) one task in a git project. It works in a new git worktree on branch pi/task-<id>; your files are not touched. Returns the task id at once — tasks take minutes. Then poll task_status (with wait_seconds) and read task_result.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "What to build or fix, with what done means. Pi has not seen your conversation." },
        repo: { type: "string", description: "Absolute path of the project (a git repository with at least one commit)." },
        model: { type: "string", description: "Optional Pi model, provider/id as `pi --list-models` shows. Default: Pi's default." },
      },
      required: ["task", "repo"],
    },
  },
  {
    name: "task_status",
    description: "What a task is doing: working, a question for you, waiting for a person, or finished. wait_seconds (max 50) waits for something to change first.",
    inputSchema: { type: "object", properties: { id: { type: "string" }, wait_seconds: { type: "number" } }, required: ["id"] },
  },
  {
    name: "answer",
    description: "Answer the question a task asked you (task_status shows it). Ask the person yourself if you do not know. Permission questions are never yours: Pi asks the person directly.",
    inputSchema: { type: "object", properties: { id: { type: "string" }, text: { type: "string" } }, required: ["id", "text"] },
  },
  {
    name: "task_result",
    description: "The result of a finished task: done, failed or needs_person, why, Pi's own report, what its checks did, and the diff of the worktree. Nothing is merged: merge the branch or copy the changes if you want them.",
    inputSchema: { type: "object", properties: { id: { type: "string" }, include_diff: { type: "boolean", description: "Default true." } }, required: ["id"] },
  },
  {
    name: "stop_task",
    description: "Stop a task. Its worktree and branch stay for you to look at or remove (git worktree remove <path>).",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "list_tasks",
    description: "Tasks started by this server, with their state.",
    inputSchema: { type: "object", properties: {} },
  },
];

export async function callTool(name, args = {}) {
  switch (name) {
    case "start_task": {
      const t = startTask(args);
      const dirty = t.dirty ? `\nNote: the repo has ${t.dirty} uncommitted change(s); the task starts from the last commit and does not see them.` : "";
      const mode = {
        careful: "",
        unattended: "\nMode: unattended. Nobody is asked; what would need permission is blocked and listed in the result.",
        yolo: "\nMode: yolo. Nobody is asked; anything inside the task's worktree is allowed, anything reaching outside it is blocked and listed in the result.",
      }[t.mode] ?? "";
      return `Started task ${t.id} in ${t.place} (branch ${t.branch}).${dirty}${mode}\nNext: task_status with id "${t.id}" and wait_seconds 50.`;
    }
    case "task_status": {
      const t = getTask(args.id);
      await waitForChange(t, args.wait_seconds);
      return statusText(t);
    }
    case "answer": {
      const t = getTask(args.id);
      if (!t.ownerQuestion) throw new Error(`Task ${t.id} has no question for you now.${t.personQuestion ? " It is waiting for a person, who answers on their own computer." : ""}`);
      t.send({ type: "extension_ui_response", id: t.ownerQuestion.uiId, ...ownerReply(t.ownerQuestion, args.text) });
      note(t, "the owner answered");
      t.ownerQuestion = null;
      t.state = "working";
      return `Answered. Task ${t.id} goes on.`;
    }
    case "task_result":
      return resultText(getTask(args.id), args.include_diff !== false);
    case "stop_task": {
      const t = getTask(args.id);
      if (t.finished) return `Task ${t.id} had already finished (${t.verdict.status}).`;
      t.stopped = true;
      t.personQuestion?.close();
      try {
        t.send({ type: "abort" });
      } catch {}
      setTimeout(() => {
        if (!t.finished) finish(t);
        try {
          t.child?.kill();
        } catch {}
      }, 5000);
      return `Stopping task ${t.id}. Its worktree stays at ${t.place}.`;
    }
    case "list_tasks":
      return tasks.size ? [...tasks.values()].map((t) => `${t.id}  ${t.state}${t.finished ? ` (${t.verdict.status})` : ""}  ${t.task.slice(0, 80)}`).join("\n") : "No tasks yet.";
    default:
      throw new Error(`Unknown tool ${name}`);
  }
}

// ---------------------------------------------------------------------------------------------
// MCP over stdio: JSON-RPC 2.0, one message per line.

const INSTRUCTIONS =
  "pi-worker runs Pi, a coding agent with its own checks, on tasks you give it. start_task returns at once; poll task_status with wait_seconds; read task_result when finished. " +
  "Answer questions Pi asks you with answer. Permission questions go to the person on their computer — you cannot answer those. Nothing is merged for you.";
const UNATTENDED_NOTE =
  " The person chooses a mode for workers (start_task says which). careful: permission questions go to the person. unattended and yolo: nobody is asked — what is not allowed is blocked, task_result lists it, and Pi's other questions come to you. Pushing and publishing are never allowed: do those yourself after reviewing the result.";

export async function handleMessage(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return null; // a notification
  const reply = (result) => ({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "pi-worker", version: VERSION },
        instructions: INSTRUCTIONS + UNATTENDED_NOTE,
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call":
      try {
        const text = await callTool(params?.name, params?.arguments ?? {});
        return reply({ content: [{ type: "text", text }] });
      } catch (e) {
        return reply({ content: [{ type: "text", text: String(e?.message ?? e) }], isError: true });
      }
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

function serve() {
  const write = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", lineSplitter(async (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    const out = await handleMessage(msg);
    if (out) write(out);
  }));
  // The agent closed us: stop the Pi processes we started. Worktrees stay.
  process.stdin.on("end", () => {
    for (const t of tasks.values()) {
      t.personQuestion?.close();
      try {
        t.child?.kill();
      } catch {}
    }
    process.exit(0);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) serve();
