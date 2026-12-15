import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import guardExt, { ALLOW_ONCE, ALWAYS_WORKER } from "../extensions/guard/index";
import { alwaysFor } from "../extensions/shared/worker-mode";
import { call, createHarness, reply, seenBy, type FauxResponseStep } from "./harness";

function lastResult(context: unknown): string {
  const last = seenBy(context as never).last as { role?: string; content?: { type: string; text?: string }[] } | undefined;
  return last?.role === "toolResult" ? (last.content ?? []).map((b) => b.text ?? "").join("\n") : "";
}

function capture(into: string[], next: FauxResponseStep = reply("noted")): FauxResponseStep {
  return ((c: unknown) => {
    into.push(lastResult(c));
    return typeof next === "function" ? (next as (c: unknown) => unknown)(c) : next;
  }) as never;
}

/** Run as a worker task in a mode. The harness gives each test a home folder of its own, where "always" answers are saved. */
function asWorker(mode: string): { restore: () => void } {
  const keys = ["PI_WORKER_TASK", "PI_WORKER_MODE", "PI_WORKER_NAME"] as const;
  const old = keys.map((k) => process.env[k]);
  Object.assign(process.env, { PI_WORKER_TASK: "t1", PI_WORKER_MODE: mode, PI_WORKER_NAME: "pi" });
  return { restore: () => keys.forEach((k, i) => (old[i] === undefined ? delete process.env[k] : (process.env[k] = old[i]))) };
}

const KEY_CMD = "node -e \"console.log('ran')\" # $FAKE_API_KEY";

describe("guard in a worker task", () => {
  it("yolo: nobody is asked; pushing, admin and files outside the copy stay blocked", async () => {
    const w = asWorker("yolo");
    const asked: string[] = [];
    const h = await createHarness({ extensions: [guardExt], ui: { select: (async (t: string) => (asked.push(t), ALLOW_ONCE)) as never } });
    // Not in the temp folder: the guard lets anyone write there.
    const outside = path.join(process.cwd(), `.guard-worker-outside-${Date.now()}.txt`);
    const outside2 = `${outside}.shell`;
    try {
      const seen: string[] = [];
      h.faux.setResponses([
        call("bash", { command: "git push origin main" }),
        capture(seen, call("bash", { command: "sudo ls" })),
        capture(seen, call("write", { path: outside, content: "x" })),
        capture(seen, call("bash", { command: `echo x > ${outside2.replace(/\\/g, "/")}` })),
        capture(seen, call("bash", { command: "node -e \"console.log('ran inside')\"" })),
        capture(seen),
      ]);
      await h.session.prompt("go");
      await h.settle();
      assert.equal(asked.length, 0, "nobody is asked in yolo mode");
      assert.match(seen[0]!, /GUARD: blocked .*push .* never allowed this, in any mode/);
      assert.match(seen[1]!, /GUARD: blocked .*administrator/);
      assert.match(seen[2]!, /GUARD: blocked .*outside the project.* reaches outside it/);
      assert.match(seen[3]!, /GUARD: blocked .*outside the task folder.* reaches outside it/);
      assert.ok(!fs.existsSync(outside) && !fs.existsSync(outside2), "nothing was written outside");
      assert.match(seen[4]!, /ran inside/);
    } finally {
      fs.rmSync(outside, { force: true });
      fs.rmSync(outside2, { force: true });
      h.dispose();
      w.restore();
    }
  });

  it("careful: the person is asked; \"Always allow for this worker\" is saved and not asked again", async () => {
    const w = asWorker("careful");
    const asked: { title: string; options: string[] }[] = [];
    const h = await createHarness({
      extensions: [guardExt],
      ui: { select: (async (title: string, options: string[]) => (asked.push({ title, options }), options.find((o) => o.startsWith(ALWAYS_WORKER)))) as never },
    });
    try {
      const seen: string[] = [];
      h.faux.setResponses([call("bash", { command: KEY_CMD }), capture(seen, call("bash", { command: KEY_CMD.replace("ran", "ran again") })), capture(seen)]);
      await h.session.prompt("go");
      await h.settle();
      assert.equal(asked.length, 1, "asked once, then remembered");
      assert.match(asked[0]!.title, /worker task t1/);
      assert.deepEqual(asked[0]!.options, [ALLOW_ONCE, `${ALWAYS_WORKER} (pi)`, "Block"]);
      assert.match(seen[0]!, /ran/);
      assert.match(seen[1]!, /ran again/);
      assert.deepEqual([...alwaysFor("pi", os.homedir())], ["secret:use a variable that can hold a key"]);
    } finally {
      h.dispose();
      w.restore();
    }
  });

  it("unattended: what would ask is blocked, unless the person said always before", async () => {
    const w = asWorker("unattended");
    const h = await createHarness({ extensions: [guardExt], ui: { select: (async () => ALLOW_ONCE) as never } });
    try {
      const seen: string[] = [];
      h.faux.setResponses([call("bash", { command: KEY_CMD }), capture(seen)]);
      await h.session.prompt("go");
      await h.settle();
      assert.match(seen[0]!, /GUARD: blocked .* runs unattended/);
      fs.mkdirSync(path.join(os.homedir(), ".pi"), { recursive: true });
      fs.writeFileSync(path.join(os.homedir(), ".pi", "worker.config.json"), JSON.stringify({ always: { pi: ["secret:use a variable that can hold a key"] } }));
      h.faux.setResponses([call("bash", { command: KEY_CMD }), capture(seen)]);
      await h.session.prompt("again");
      await h.settle();
      assert.match(seen[1]!, /ran/, "remembered: allowed without asking");
    } finally {
      h.dispose();
      w.restore();
    }
  });
});
