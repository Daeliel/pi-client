/**
 * The parts of the Claude worker that need no Claude: the command line, the task prompt,
 * reading Claude Code's stream-json output, and the result Pi gets back.
 */

export const PERMISSION_TOOL = "mcp__pi_permissions__decide";
export const MAX_DIFF = 60_000;

/** A model name for --model: an alias (sonnet, opus, haiku) or a full id. Nothing a shell could read. */
export function validModel(model: string | undefined): string | undefined {
  const m = model?.trim();
  if (!m) return undefined;
  if (!/^[\w.:@/-]+$/.test(m)) throw new Error(`Not a model name: ${m}`);
  return m;
}

export function claudeArgs(opts: { mcpConfig: string; model?: string; resume?: string }): string[] {
  return [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    // Every permission question goes to Pi's tool; none is skipped.
    "--permission-mode",
    "manual",
    "--permission-prompt-tool",
    PERMISSION_TOOL,
    // Only Pi's permission server: the person's own MCP servers stay out of a worker's run.
    "--strict-mcp-config",
    "--mcp-config",
    opts.mcpConfig,
    ...(opts.model ? ["--model", opts.model] : []),
    ...(opts.resume ? ["--resume", opts.resume] : []),
  ];
}

export function taskPrompt(task: string, id: string): string {
  return `${task.trim()}

(Task ${id}, given to you by Pi, another coding agent. Work only in this folder: it is a git worktree of its own on its own branch, and nothing here reaches the person's project until they merge it. You may commit here; do not push or publish — that is never allowed.
When you finish, end your reply with these three lines:
STATUS: done | failed
SUMMARY: what changed and why
HOW CHECKED: what you ran or looked at, and what it showed
If something only the task owner knows decides the work, stop and end your reply with one line instead:
QUESTION: <the question>)`;
}

export interface StreamState {
  sessionId?: string;
  /** The last tool Claude started, for progress. */
  now?: string;
  result?: { text: string; isError: boolean; costUsd?: number; turns?: number; subtype?: string };
}

/** One line of `claude -p --output-format stream-json --verbose`. */
export function readStreamLine(state: StreamState, line: string): void {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return;
  }
  if (typeof o.session_id === "string") state.sessionId = o.session_id;
  if (o.type === "assistant") {
    const content = (o.message as { content?: unknown[] } | undefined)?.content;
    for (const c of Array.isArray(content) ? content : []) {
      const part = c as { type?: string; name?: string; input?: Record<string, unknown> };
      if (part.type === "tool_use" && part.name) {
        const arg = part.input?.command ?? part.input?.file_path ?? part.input?.pattern ?? "";
        state.now = `${part.name}${typeof arg === "string" && arg ? ` ${arg.slice(0, 80)}` : ""}`;
      }
    }
  }
  if (o.type === "result") {
    state.result = {
      text: typeof o.result === "string" ? o.result : "",
      isError: o.is_error === true,
      costUsd: typeof o.total_cost_usd === "number" ? o.total_cost_usd : undefined,
      turns: typeof o.num_turns === "number" ? o.num_turns : undefined,
      subtype: typeof o.subtype === "string" ? o.subtype : undefined,
    };
  }
}

export interface Report {
  status: "done" | "failed" | "question" | "unknown";
  question?: string;
}

/** Claude's closing lines: STATUS / SUMMARY / HOW CHECKED, or QUESTION. */
export function readReport(text: string): Report {
  const q = text.match(/^\s*QUESTION:\s*(.+)$/im);
  if (q) return { status: "question", question: q[1]!.trim() };
  const s = text.match(/^\s*STATUS:\s*(done|failed)\b/im);
  return { status: s ? (s[1]!.toLowerCase() as "done" | "failed") : "unknown" };
}

export interface TaskView {
  id: string;
  place: string;
  branch: string;
  root: string;
  model?: string;
  report: Report;
  reply: string;
  error?: string;
  blocked: string[];
  costUsd?: number;
  turns?: number;
  seconds: number;
  diff: { stat: string; diff: string; commits: number; error?: string };
}

export function resultText(t: TaskView): string {
  const head =
    t.error && !t.reply
      ? `Claude task ${t.id}: FAILED — ${t.error}`
      : t.report.status === "question"
        ? `Claude task ${t.id}: QUESTION — answer it with continue_claude_task (id "${t.id}").`
        : `Claude task ${t.id}: ${t.report.status === "unknown" ? "FINISHED (no STATUS line — read the reply)" : t.report.status.toUpperCase()}`;
  const cost = [t.costUsd !== undefined ? `$${t.costUsd.toFixed(2)}` : "", t.turns ? `${t.turns} turns` : "", `${t.seconds} s`, t.model ? `model ${t.model}` : ""].filter(Boolean).join(" · ");
  const out = [
    head,
    "",
    `Claude's reply (its own account — check it against the diff):`,
    t.reply.trim() || "(none)",
    ...(t.blocked.length ? ["", "Blocked (not allowed for Claude):", ...t.blocked.map((b) => `  - ${b}`)] : []),
    "",
    `Worktree: ${t.place} (branch ${t.branch}, from ${t.root}). ${t.diff.commits ? `Claude made ${t.diff.commits} commit(s) there; ` : ""}nothing is merged — ask the person before merging.`,
    `Changes:\n${t.diff.stat || "(none)"}`,
    `Run: ${cost}`,
  ];
  if (t.diff.error) out.push(`Diff could not be read: ${t.diff.error}`);
  else if (t.diff.diff) out.push("", "Diff:", t.diff.diff.length > MAX_DIFF ? `${t.diff.diff.slice(0, MAX_DIFF)}\n… cut at ${MAX_DIFF} characters; the rest: git -C "${t.place}" diff` : t.diff.diff);
  return out.join("\n");
}

/** A request that is about Claude doing work: then the tools are offered. */
export function mentionsClaude(text: string): boolean {
  return /\bclaude\b/i.test(text);
}
