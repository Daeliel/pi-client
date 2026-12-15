import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { claudeDetail, claudeFindings } from "../guard/claude-tools";
import { plainAsk } from "../guard/plain";
import { rememberKey, workerDecision } from "../guard/worker-policy";
import { killTree, shellQuote } from "../shared/run-command";
import { syncOwnedTools } from "../shared/tool-activation";
import { alwaysFor, modeFor, rememberAlways, workerTask } from "../shared/worker-mode";
import { makeWorktree, worktreeDiff } from "../shared/worktree";
import { claudeArgs, mentionsClaude, readReport, readStreamLine, resultText, taskPrompt, validModel, type StreamState, type TaskView } from "./claude";
import { someoneThere } from "../shared/attended";

/**
 * Claude worker: Pi hands a task to Claude Code (`claude -p`, the person's own Claude CLI and
 * subscription). The task runs in its own git worktree on branch claude/task-<id>; Pi gets
 * Claude's reply, the diff and what was blocked. Nothing is merged.
 *
 * Claude's permission questions go through worker/claude-permissions.mjs to a one-task local
 * address here, and are judged like a Pi worker's: the guard's rules and the person's
 * /worker mode for "claude". When the mode says ask, the PERSON is asked in Pi's UI — never
 * the orchestrating model. Claude's questions about the task end its run with QUESTION:,
 * and Pi answers with continue_claude_task.
 */

const WORKER = "claude";
const TOOLS = ["delegate_to_claude", "continue_claude_task"] as const;
const ALLOW_ONCE = "Allow once";
const ALWAYS = `Always allow for this worker (${WORKER})`;
const BLOCK = "Don't allow";

interface Task {
  id: string;
  root: string;
  place: string;
  branch: string;
  base: string;
  model?: string;
  sessionId?: string;
  blocked: string[];
}

const here = path.dirname(fileURLToPath(import.meta.url));
const PERMISSION_SERVER = path.resolve(here, "..", "..", "worker", "claude-permissions.mjs");

function claudeOnPath(): boolean {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", ["claude"], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

export default function (pi: ExtensionAPI) {
  if (workerTask()) return; // a worker does not hand work on
  const tasks = new Map<string, Task>();
  let available: boolean | undefined;
  let wanted = false;

  pi.on("session_start", async () => {
    wanted = false;
    syncOwnedTools(pi, TOOLS, []);
  });
  pi.on("input", async (event) => {
    if (!wanted && mentionsClaude(event.text)) {
      available ??= claudeOnPath();
      wanted = available;
    }
    syncOwnedTools(pi, TOOLS, wanted ? TOOLS : []);
  });

  /** Judge one permission question from Claude; ask the person when the mode says so. */
  async function judge(ctx: ExtensionContext, t: Task, toolName: string, input: Record<string, unknown>): Promise<{ behavior: "allow" | "deny"; message?: string }> {
    const findings = claudeFindings(toolName, input, t.place);
    if (findings.length === 0) return { behavior: "allow" };
    const mode = modeFor(WORKER);
    const always = alwaysFor(WORKER);
    const decisions = findings.map((f) => ({ f, d: workerDecision(f, mode, always) }));
    const detail = claudeDetail(toolName, input);
    const blocked = decisions.filter((x) => x.d === "block").map((x) => x.f);
    if (blocked.length) {
      const whats = [...new Set(blocked.map((f) => f.what))].join(", and ");
      t.blocked.push(`${whats}: ${detail}`.slice(0, 400));
      const why = blocked.some((f) => f.hard)
        ? "Workers are never allowed this (pushing, publishing, admin rights, disks, running a download)."
        : mode === "yolo"
          ? "It reaches outside your task's worktree."
          : `Nobody is here to approve it (${mode} mode).`;
      return { behavior: "deny", message: `Blocked: this would ${whats}. ${why} Do not try another way; if the task needs it, say so in your reply.` };
    }
    const ask = decisions.filter((x) => x.d === "ask").map((x) => x.f);
    if (ask.length === 0) return { behavior: "allow" };
    if (!someoneThere(ctx)) {
      t.blocked.push(`nobody to ask: ${detail}`.slice(0, 400));
      return { behavior: "deny", message: "Blocked: nobody is here to approve it (autopilot or no UI)." };
    }
    const whats = [...new Set(ask.map((f) => f.what))].join(", and ");
    const pick = await ctx.ui.select(`Claude (task ${t.id}) wants to ${whats}:\n  ${detail}\n${plainAsk(ask).why}`, [ALLOW_ONCE, ALWAYS, BLOCK], {
      blockedKind: "permission",
    } as never);
    if (pick === ALWAYS) rememberAlways(WORKER, [...new Set(ask.map(rememberKey))]);
    if (pick === ALLOW_ONCE || pick === ALWAYS) return { behavior: "allow" };
    t.blocked.push(`the person said no: ${detail}`.slice(0, 400));
    return { behavior: "deny", message: "The person said no. Do not try another way; if the task needs it, say so in your reply." };
  }

  /** A one-task local address the permission server forwards Claude's questions to. */
  async function openBridge(ctx: ExtensionContext, t: Task): Promise<{ url: string; key: string; close: () => void }> {
    const key = randomBytes(24).toString("hex");
    let queue = Promise.resolve();
    const server = http.createServer((req, res) => {
      if (req.method !== "POST" || req.headers.authorization !== `Bearer ${key}`) {
        res.writeHead(403).end();
        return;
      }
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (d) => (body.length < 1_000_000 ? (body += d) : req.destroy()));
      req.on("end", () => {
        // One question at a time: two dialogs at once would confuse the person.
        queue = queue.then(async () => {
          let answer: { behavior: string; message?: string };
          try {
            const q = JSON.parse(body) as { tool_name?: string; input?: Record<string, unknown> };
            answer = await judge(ctx, t, String(q.tool_name ?? ""), q.input && typeof q.input === "object" ? q.input : {});
          } catch (e) {
            answer = { behavior: "deny", message: `Could not judge it: ${e instanceof Error ? e.message : String(e)}` };
          }
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(answer));
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    return { url: `http://127.0.0.1:${port}/decide`, key, close: () => server.close() };
  }

  async function run(ctx: ExtensionContext, t: Task, message: string, signal: AbortSignal | undefined, progress: (s: string) => void): Promise<string> {
    const started = Date.now();
    const bridge = await openBridge(ctx, t);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-claude-"));
    const mcpConfig = path.join(tmp, "mcp.json");
    fs.writeFileSync(
      mcpConfig,
      JSON.stringify({ mcpServers: { pi_permissions: { command: process.execPath, args: [PERMISSION_SERVER], env: { PIW_PERMISSION_URL: bridge.url, PIW_PERMISSION_KEY: bridge.key } } } }),
    );
    const state: StreamState = {};
    let stderr = "";
    try {
      const args = claudeArgs({ mcpConfig, model: t.model, resume: t.sessionId });
      // claude is claude.cmd / claude.ps1 on Windows and runs through the shell: every argument is fixed,
      // checked (model) or a path we made, and quoted. The task text goes in on stdin, never on the command line.
      const child = spawn("claude", process.platform === "win32" ? args.map((a) => shellQuote(a)) : args, {
        cwd: t.place,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: process.platform === "win32",
        detached: process.platform !== "win32",
      });
      const stop = () => killTree(child);
      signal?.addEventListener("abort", stop, { once: true });
      child.stdin.end(message);
      let buf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        buf += d;
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          readStreamLine(state, buf.slice(0, i));
          buf = buf.slice(i + 1);
          if (state.now) progress(`Claude (task ${t.id}): ${state.now}`);
        }
      });
      child.stderr.on("data", (d) => (stderr = (stderr + String(d)).slice(-3000)));
      const code = await new Promise<number | null>((resolve) => {
        child.on("error", () => resolve(-1));
        child.on("close", resolve);
      });
      signal?.removeEventListener("abort", stop);
      if (buf.trim()) readStreamLine(state, buf);
      if (state.sessionId) t.sessionId = state.sessionId;
      const reply = state.result?.text ?? "";
      const error = signal?.aborted
        ? "stopped"
        : !state.result
          ? `Claude Code ended without a result (exit ${code})${stderr.trim() ? `: ${stderr.trim().split("\n").slice(-3).join(" ")}` : ""}`
          : state.result.isError
            ? `Claude Code reported an error (${state.result.subtype ?? "error"})`
            : undefined;
      const view: TaskView = {
        id: t.id,
        place: t.place,
        branch: t.branch,
        root: t.root,
        model: t.model,
        report: readReport(reply),
        reply,
        error,
        blocked: t.blocked,
        costUsd: state.result?.costUsd,
        turns: state.result?.turns,
        seconds: Math.round((Date.now() - started) / 1000),
        diff: worktreeDiff(t.place, t.base),
      };
      return resultText(view);
    } finally {
      bridge.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  pi.registerTool({
    name: "delegate_to_claude",
    label: "Delegate to Claude",
    description:
      "Hand one task to Claude Code (the person's Claude CLI). It works in its own git worktree on branch claude/task-<id>; your files are not touched. " +
      "Waits until Claude finishes, then returns its reply, what was blocked, and the diff. Nothing is merged. " +
      "Claude's permission questions go to the person, never to you. Each run costs the person Claude usage: give it whole tasks, not one-liners.",
    parameters: Type.Object({
      task: Type.String({ description: "What to build or fix, with what done means. Claude has not seen this conversation." }),
      repo: Type.Optional(Type.String({ description: "The git project (default: this one)." })),
      model: Type.Optional(Type.String({ description: "Claude model: sonnet, opus, haiku, or a full id. Default: Claude Code's default." })),
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const id = randomBytes(3).toString("hex");
      const model = validModel(params.model);
      const wt = makeWorktree(path.resolve(ctx.cwd, params.repo ?? "."), id, { prefix: "claude", suffix: "claude-tasks" });
      const t: Task = { id, ...wt, model, blocked: [] };
      tasks.set(id, t);
      const progress = (text: string) => onUpdate?.({ content: [{ type: "text", text }], details: {} });
      progress(`Claude (task ${id}) is working in ${wt.place} — mode for Claude: ${modeFor(WORKER)}.`);
      const text = await run(ctx, t, taskPrompt(params.task, id), signal, progress);
      const dirty = wt.dirty ? `\nNote: the project had ${wt.dirty} uncommitted change(s); the task started from the last commit and did not see them.` : "";
      return { content: [{ type: "text", text: text + dirty }], details: {} };
    },
  });

  pi.registerTool({
    name: "continue_claude_task",
    label: "Continue Claude Task",
    description: "Send Claude a follow-up in a task it already worked on: the answer to its QUESTION, or what to fix. Same worktree, same conversation.",
    parameters: Type.Object({
      id: Type.String({ description: "The task id delegate_to_claude gave." }),
      message: Type.String({ description: "Your answer or follow-up." }),
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const t = tasks.get(params.id.trim());
      if (!t) throw new Error(`No Claude task ${params.id} in this session.`);
      if (!t.sessionId) throw new Error(`Claude task ${t.id} has no conversation to continue (it did not start).`);
      const progress = (text: string) => onUpdate?.({ content: [{ type: "text", text }], details: {} });
      const text = await run(ctx, t, params.message, signal, progress);
      return { content: [{ type: "text", text }], details: {} };
    },
  });
}
