import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { claudeFindings } from "../guard/claude-tools.ts";
import { workerDecision } from "../guard/worker-policy.ts";
import { claudeArgs, PERMISSION_TOOL, readReport, readStreamLine, resultText, taskPrompt, validModel, type StreamState } from "./claude.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const permissionServer = pathToFileURL(path.join(here, "..", "..", "worker", "claude-permissions.mjs")).href;

describe("claude worker", () => {
  it("runs Claude headless with every permission question sent to Pi, and only Pi's MCP server", () => {
    const a = claudeArgs({ mcpConfig: "/tmp/m.json", model: "sonnet", resume: "s-1" });
    assert.deepEqual(a.slice(0, 1), ["-p"]);
    assert.ok(a.includes("--strict-mcp-config"));
    assert.equal(a[a.indexOf("--permission-prompt-tool") + 1], PERMISSION_TOOL);
    assert.equal(a[a.indexOf("--permission-mode") + 1], "manual", "nothing is skipped");
    assert.ok(!a.some((x) => /bypass|dangerously/i.test(x)));
    assert.deepEqual(a.slice(-4), ["--model", "sonnet", "--resume", "s-1"]);
    assert.throws(() => validModel("sonnet; rm -rf /"));
    assert.equal(validModel(" opus "), "opus");
  });

  it("tells Claude it may commit but never push, and how to end", () => {
    const p = taskPrompt("Add a README", "ab12");
    assert.match(p, /You may commit here; do not push or publish/);
    assert.match(p, /STATUS: done \| failed/);
    assert.match(p, /QUESTION:/);
  });

  it("reads Claude's stream: session, progress, result", () => {
    const s: StreamState = {};
    readStreamLine(s, JSON.stringify({ type: "system", subtype: "init", session_id: "abc" }));
    readStreamLine(s, JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "npm test" } }] } }));
    assert.equal(s.now, "Bash npm test");
    readStreamLine(s, "not json");
    readStreamLine(s, JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done.\nSTATUS: done", total_cost_usd: 0.42, num_turns: 3, session_id: "abc" }));
    assert.equal(s.sessionId, "abc");
    assert.deepEqual(s.result, { text: "Done.\nSTATUS: done", isError: false, costUsd: 0.42, turns: 3, subtype: "success" });
  });

  it("reads STATUS and QUESTION lines", () => {
    assert.deepEqual(readReport("all good\nSTATUS: done\nSUMMARY: x"), { status: "done" });
    assert.deepEqual(readReport("STATUS: Failed"), { status: "failed" });
    assert.deepEqual(readReport("Hmm.\nQUESTION: Blue or green?"), { status: "question", question: "Blue or green?" });
    assert.deepEqual(readReport("no lines"), { status: "unknown" });
  });

  it("the result says nothing is merged and lists what was blocked", () => {
    const text = resultText({
      id: "ab12", place: "/p.claude-tasks/ab12", branch: "claude/task-ab12", root: "/p", report: { status: "done" }, reply: "STATUS: done",
      blocked: ["push to another repository (git push): Bash: git push"], costUsd: 0.5, turns: 4, seconds: 30,
      diff: { stat: " a.txt | 1 +", diff: "+hi", commits: 1 },
    });
    assert.match(text, /^Claude task ab12: DONE/);
    assert.match(text, /Blocked \(not allowed for Claude\):\n {2}- push/);
    assert.match(text, /Claude made 1 commit\(s\) there; nothing is merged — ask the person before merging/);
    assert.match(text, /\$0\.50 · 4 turns · 30 s/);
  });

  it("judges Claude's tools by the guard's rules", () => {
    const cwd = path.resolve("/proj/x.claude-tasks/ab12");
    const none = new Set<string>();
    const decide = (tool: string, input: Record<string, unknown>, mode: "careful" | "unattended" | "yolo") => {
      const fs = claudeFindings(tool, input, cwd);
      return fs.length === 0 ? "allow" : fs.map((f) => workerDecision(f, mode, none)).includes("block") ? "block" : fs.some((f) => workerDecision(f, mode, none) === "ask") ? "ask" : "allow";
    };
    assert.equal(decide("Write", { file_path: path.join(cwd, "src/a.ts"), content: "x" }, "careful"), "allow", "inside the copy");
    assert.equal(decide("Bash", { command: "npm test && git commit -am wip" }, "careful"), "allow", "ordinary work and commits");
    assert.equal(decide("Bash", { command: "git push origin main" }, "yolo"), "block");
    assert.equal(decide("Edit", { file_path: path.resolve("/etc/hosts"), old_string: "a", new_string: "b" }, "careful"), "ask");
    assert.equal(decide("Edit", { file_path: path.resolve("/etc/hosts"), old_string: "a", new_string: "b" }, "yolo"), "block");
    assert.equal(decide("Edit", { file_path: path.resolve("/etc/hosts"), old_string: "a", new_string: "b" }, "unattended"), "block");
    assert.equal(decide("Bash", { command: "echo x > ../../notes.txt" }, "yolo"), "block", "shell write outside the copy");
    assert.equal(decide("PowerShell", { command: "Copy-Item a.txt -Destination ~/a.txt" }, "careful"), "ask");
    assert.equal(decide("Bash", { command: "npm run build > build.log 2>&1" }, "yolo"), "allow");
    assert.equal(decide("Read", { file_path: path.join(cwd, ".env") }, "careful"), "ask");
    assert.equal(decide("WebSearch", { query: "x" }, "unattended"), "allow");
  });

  it("the permission server passes Pi's answer on, and denies when Pi cannot be reached", async () => {
    const { decide } = (await import(permissionServer)) as { decide: (a: unknown, f?: typeof fetch) => Promise<{ behavior: string; message?: string; updatedInput?: unknown }> };
    // Without its task address it denies.
    assert.equal((await decide({ tool_name: "Bash", input: { command: "ls" } })).behavior, "deny");
  });

  it("the permission server forwards the question to Pi's address with its key, and returns Pi's answer", async () => {
    const http = await import("node:http");
    const { spawn } = await import("node:child_process");
    const seen: { auth?: string; body: string }[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        seen.push({ auth: req.headers.authorization, body });
        const q = JSON.parse(body);
        res.end(JSON.stringify(q.input.command === "git push" ? { behavior: "deny", message: "never" } : { behavior: "allow" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/decide`;
    const child = spawn(process.execPath, [fileURLToPath(permissionServer)], { env: { ...process.env, PIW_PERMISSION_URL: url, PIW_PERMISSION_KEY: "k1" }, stdio: ["pipe", "pipe", "ignore"] });
    const replies: Record<number, string> = {};
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const m = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        replies[m.id] = m.result?.content?.[0]?.text ?? JSON.stringify(m.result);
      }
    });
    const call = (id: number, command: string) =>
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "decide", arguments: { tool_name: "Bash", input: { command } } } }) + "\n");
    try {
      call(1, "npm test");
      call(2, "git push");
      for (let n = 0; n < 100 && !(replies[1] && replies[2]); n++) await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(JSON.parse(replies[1]!), { behavior: "allow", updatedInput: { command: "npm test" } });
      assert.deepEqual(JSON.parse(replies[2]!), { behavior: "deny", message: "never" });
      assert.equal(seen[0]!.auth, "Bearer k1");
      assert.deepEqual(JSON.parse(seen[0]!.body), { tool_name: "Bash", input: { command: "npm test" } });
    } finally {
      child.stdin.end();
      server.close();
    }
  });
});
