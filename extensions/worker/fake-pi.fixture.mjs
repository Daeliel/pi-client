// A stand-in for `pi --mode rpc` in the worker tests: one scripted task.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const entry = (customType, data) => out({ type: "entry_appended", entry: { type: "custom", customType, data } });
let buf = "";
const waiting = new Map();
const ask = (rec) => new Promise((r) => { waiting.set(rec.id, r); out({ type: "extension_ui_request", ...rec }); });
process.stdin.setEncoding("utf8");
process.stdin.on("end", () => process.exit(0)); // like Pi: input closed, stop
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (msg.type === "prompt") run(msg);
    if (msg.type === "extension_ui_response") waiting.get(msg.id)?.(msg);
  }
});
async function run(msg) {
  out({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
  out({ type: "agent_start" });
  entry("pi-client.app", { kind: "ask", type: "permission", say: "I'd like to delete the build folder.", options: [], dialogTitle: "Allow rm -rf build?", for: "owner" });
  const perm = await ask({ id: "ui-1", method: "select", title: "Allow rm -rf build?", options: ["Allow", "Block"] });
  entry("pi-client.app", { kind: "edge", decision: perm.value === "Allow" ? "allowed" : "blocked", by: "you", say: "delete the build folder" });
  entry("pi-client.app", { kind: "ask", type: "tell", for: "owner", say: "Blue or green?", options: [], dialogTitle: "Question from Pi (task x, 1)" });
  const owner = await ask({ id: "ui-2", method: "input", title: "Question from Pi (task x, 1)" });
  fs.writeFileSync("color.txt", owner.value + "\n");
  if (process.env.FAKE_PI_COMMIT) {
    // Like a real run: Pi commits its work, and the guard writes its log.
    execFileSync("git", ["add", "color.txt"]);
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "colour"]);
    fs.mkdirSync(".pi", { recursive: true });
    fs.writeFileSync(".pi/guard-log.jsonl", "{}\n");
  }
  entry("pi-client.worker", { kind: "gate", lane: "verify" });
  out({ type: "agent_start" });
  entry("pi-client.worker", { kind: "report", status: "done", summary: "Wrote color.txt", howChecked: "read it back" });
  out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "All done." }] } });
  out({ type: "agent_settled", aborted: false });
}
