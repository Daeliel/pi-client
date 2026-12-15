#!/usr/bin/env node
// claude-permissions: the MCP server a Claude worker's permission questions go to
// (claude -p … --permission-prompt-tool mcp__pi_permissions__decide).
//
// Pi starts Claude Code with this server in its --mcp-config and a one-task address and key.
// Each question (tool name and input) goes to Pi, which judges it with the guard's rules and
// the person's /worker mode, asks the person when the mode says so, and answers allow or deny.
// Nothing reachable: deny. The orchestrating model never answers these.
//
// Plain Node, no dependencies.

const URL = process.env.PIW_PERMISSION_URL;
const KEY = process.env.PIW_PERMISSION_KEY;
const TIMEOUT_MS = 15 * 60_000; // a person may take a while to answer

const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const deny = (message) => ({ behavior: "deny", message });

export async function decide(args, fetchFn = fetch) {
  if (!URL || !KEY) return deny("No Pi to ask: this permission server was started without its task address.");
  try {
    const res = await fetchFn(URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ tool_name: args?.tool_name, input: args?.input ?? {} }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return deny(`Pi refused the question (${res.status}).`);
    const answer = await res.json();
    if (answer?.behavior === "allow") return { behavior: "allow", updatedInput: args?.input ?? {} };
    return deny(typeof answer?.message === "string" ? answer.message : "Not allowed.");
  } catch (e) {
    return deny(`Could not reach Pi to ask (${e instanceof Error ? e.message : String(e)}).`);
  }
}

const TOOL = {
  name: "decide",
  description: "Decide whether Claude may use a tool. Pi judges it; the person is asked when needed.",
  inputSchema: {
    type: "object",
    properties: { tool_name: { type: "string" }, input: { type: "object" }, tool_use_id: { type: "string" } },
    required: ["tool_name", "input"],
  },
};

async function handle(m) {
  if (m.id === undefined) return; // a notification
  const reply = (result) => send({ jsonrpc: "2.0", id: m.id, result });
  switch (m.method) {
    case "initialize":
      return reply({ protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "pi_permissions", version: "0.1.0" } });
    case "tools/list":
      return reply({ tools: [TOOL] });
    case "tools/call": {
      const answer = m.params?.name === "decide" ? await decide(m.params?.arguments) : deny(`Unknown tool ${m.params?.name}`);
      return reply({ content: [{ type: "text", text: JSON.stringify(answer) }] });
    }
    default:
      return reply({});
  }
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop());
if (isMain) {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      void handle(m);
    }
  });
  process.stdin.on("end", () => process.exit(0));
}
