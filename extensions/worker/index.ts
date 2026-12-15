import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { emitApp, newAskId } from "../shared/app-events";
import { getClaimedGate } from "../shared/gate-orchestrator";
import { wordCompletions } from "../shared/completions";
import {
  clearMode,
  forgetAlways,
  modeFor,
  readWorkerConfig,
  setMode,
  WORKER_MODES,
  workerConfigPath,
  workerMode,
  workerNobodyAsked,
  workerTask,
  type WorkerMode,
} from "../shared/worker-mode";
import { setStatusPart } from "../shared/status-line";

const MODE_TEXT: Record<WorkerMode, string> = {
  careful: "risky things ask you in a window",
  unattended: "nobody is asked; what would ask is blocked and listed in the task result",
  yolo: "nobody is asked; everything inside the task's own copy is allowed",
};

export const YOLO_WARNING =
  "Workers will change, delete and run anything inside their task copy without asking you. " +
  "Your real project is untouched until you merge a task's branch, so check what you merge. " +
  "Still blocked: files outside the copy, secrets, pushing, publishing, admin rights, disks, and running scripts straight from the internet.";

/** One line per worker setting, for /worker. */
function modeLines(): string[] {
  const c = readWorkerConfig();
  const lines = [`Worker mode: ${modeFor("")} — ${MODE_TEXT[modeFor("")]}`];
  for (const [name, mode] of Object.entries(c.workers ?? {})) lines.push(`  ${name}: ${mode} (its own)`);
  for (const [name, keys] of Object.entries(c.always ?? {})) if (keys?.length) lines.push(`  ${name} always allowed: ${keys.length} kind(s) of action (/worker forget ${name})`);
  return lines;
}

/**
 * Worker mode: Pi doing one task for another agent (Claude Code, Codex, a planner) through
 * the pi-worker MCP server (worker/pi-worker.mjs). The server starts Pi with PI_WORKER_TASK
 * set; only then are these tools offered.
 *
 * - ask_task_owner: a question for whoever gave the task. Marked `for: "owner"`, so the server
 *   hands it to the orchestrator. Every other dialog (the guard's above all) goes to the person.
 * - report_result: the model's own account at the end. The server sets it beside what the
 *   checks did, which it reads from the entries below.
 */

export const WORKER_ENTRY = "pi-client.worker";

export default function (pi: ExtensionAPI) {
  const serverFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "worker", "pi-worker.mjs");

  pi.registerCommand("worker", {
    description: "Let Claude Code, Codex or another agent give Pi tasks; /worker mode careful|unattended|yolo [worker]",
    getArgumentCompletions: wordCompletions({
      mode: {
        description: "how much workers may do without asking (add a worker name for its own)",
        next: { careful: MODE_TEXT.careful, unattended: MODE_TEXT.unattended, yolo: MODE_TEXT.yolo, default: "a worker follows the default again: /worker mode default <worker>" },
      },
      forget: { description: "forget the \"always allow\" answers (add a worker name for one)" },
    }),
    handler: async (args, ctx) => {
      const [first = "", second = "", third = ""] = args.trim().toLowerCase().split(/\s+/);
      if ((first === "mode" && second) || first === "forget") {
        if (workerTask()) {
          ctx.ui.notify("Not from inside a worker task: change it in your own Pi.", "warning");
          return;
        }
      }
      if (first === "mode") {
        if (second === "default" && third) {
          clearMode(third);
          ctx.ui.notify(`${third} follows the default mode again (${modeFor(third)}).`, "info");
          return;
        }
        if (!second) {
          ctx.ui.notify(modeLines().join("\n"), "info");
          return;
        }
        if (!(WORKER_MODES as string[]).includes(second)) {
          ctx.ui.notify(`Modes: ${WORKER_MODES.join(", ")}. /worker mode <mode> [worker]`, "warning");
          return;
        }
        const mode = second as WorkerMode;
        if (mode === "yolo") {
          const yes = ctx.hasUI && (await ctx.ui.confirm(`Yolo mode${third ? ` for ${third}` : ""}`, `${YOLO_WARNING}\n\nTurn it on?`));
          if (!yes) {
            ctx.ui.notify("Yolo mode not turned on.", "info");
            return;
          }
        }
        setMode(mode, third || undefined);
        ctx.ui.notify(`${third ? `${third}: ` : "Workers: "}${mode} — ${MODE_TEXT[mode]}. From the next task on. Saved in ${workerConfigPath()}.`, "info");
        return;
      }
      if (first === "forget") {
        const names = second ? [second] : Object.keys(readWorkerConfig().always ?? {});
        const n = names.reduce((sum, name) => sum + forgetAlways(name), 0);
        ctx.ui.notify(n ? `Forgot ${n} "always allow" answer(s)${second ? ` for ${second}` : ""}.` : "Nothing to forget.", "info");
        return;
      }
      const node = JSON.stringify(serverFile);
      ctx.ui.notify(
        [
          "pi-worker: other agents give Pi tasks through MCP. Each task runs in its own git worktree;",
          "permission questions go to you, never to the agent.",
          ...modeLines(),
          "",
          "Claude Code:",
          `  claude mcp add pi-worker -- node ${node}`,
          "Codex (~/.codex/config.toml):",
          "  [mcp_servers.pi-worker]",
          '  command = "node"',
          `  args = [${node}]`,
          "  tool_timeout_sec = 120",
          "Any other MCP client: command node, argument the path above.",
        ].join("\n"),
        "info",
      );
    },
  });

  // Yolo is shown while it is on, so it is never forgotten.
  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI || workerTask()) return;
    const c = readWorkerConfig();
    const yolo = modeFor("") === "yolo" || Object.values(c.workers ?? {}).includes("yolo");
    setStatusPart(ctx.ui, "worker", yolo ? "workers: YOLO" : undefined);
  });

  const task = workerTask();
  if (!task) return;

  pi.registerTool({
    name: "ask_task_owner",
    label: "Ask Task Owner",
    description:
      "Ask whoever gave you this task a question only they can answer (what they meant, which option they want). " +
      "Waits for the answer. Do not use it for permission — the harness asks the person itself.",
    parameters: Type.Object({
      question: Type.String({ description: "The question, complete enough to answer without seeing your work." }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const askId = newAskId();
      const title = `Question from Pi (task ${task}, ${askId})`;
      emitApp(pi, ctx, { kind: "ask", askId, type: "tell", for: "owner", say: params.question, options: [], dialogTitle: title });
      const answer = await ctx.ui.input(title, params.question);
      const text = answer?.trim()
        ? `The task owner answered: ${answer.trim()}`
        : "No answer came. Go on with your best judgement and say what you assumed in report_result.";
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  pi.registerTool({
    name: "report_result",
    label: "Report Result",
    description:
      "Call once when the task is finished or cannot be finished: done or failed, what you did, and how you checked it. " +
      "Be exact — the owner compares it with the checks the harness ran.",
    parameters: Type.Object({
      status: Type.Union([Type.Literal("done"), Type.Literal("failed")]),
      summary: Type.String({ description: "What changed and why, in a few lines." }),
      how_checked: Type.String({ description: "What you ran or looked at to know it works, and what it showed." }),
    }),
    async execute(_id, params) {
      pi.appendEntry(WORKER_ENTRY, { kind: "report", status: params.status, summary: params.summary, howChecked: params.how_checked });
      return { content: [{ type: "text", text: "Reported. Stop here unless a check asks for more." }], details: {} };
    },
  });

  pi.on("before_agent_start", async (event) => ({
    systemPrompt:
      `${event.systemPrompt}\n\n## Worker mode\n` +
      "This task comes from another agent (the task owner), not from a person typing. Work only in this folder; it is a git worktree of its own. " +
      "When something only the owner knows decides the work, use ask_task_owner. Never ask the owner for permission — the harness asks the person. " +
      "When finished, or when you cannot finish, call report_result once." +
      (workerNobodyAsked()
        ? ` Nobody is at the computer (${workerMode()} mode): what the guard blocks stays blocked. Do not look for another way; if the task needs it, report failed and say what is needed.`
        : ""),
  }));

  // Listed last in package.json, so every gate has already decided for this run.
  pi.on("agent_end", async () => {
    const gate = getClaimedGate();
    if (gate) pi.appendEntry(WORKER_ENTRY, { kind: "gate", lane: gate });
  });
}
