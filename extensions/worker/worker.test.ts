import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dangerousCommand, outwardCommand, type Finding } from "../guard/rules";
import { rememberKey, workerDecision } from "../guard/worker-policy";
import {
  alwaysFor,
  clearMode,
  forgetAlways,
  modeFor,
  rememberAlways,
  setMode,
  workerConfigPath,
  workerMode,
  workerNobodyAsked,
} from "../shared/worker-mode";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(here, "..", "..", "worker", "pi-worker.mjs");
const load = async () => (await import(pathToFileURL(serverPath).href as string)) as any;

function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "piw-repo-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, windowsHide: true });
  git("init", "-q");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "start");
  return dir;
}

describe("pi-worker", () => {
  it("sends only questions Pi marked for the owner to the owner; permission always to the person", async () => {
    const w = await load();
    assert.equal(w.routeDialog({ method: "input" }, { for: "owner", type: "tell" }), "owner");
    assert.equal(w.routeDialog({ method: "select" }, { for: "owner", type: "permission" }), "person");
    assert.equal(w.routeDialog({ method: "select" }, undefined), "person");
    assert.equal(w.routeDialog({ method: "confirm" }, { type: "question" }), "person");
    assert.equal(w.routeDialog({ method: "notify" }, undefined), "ignore");
  });

  it("unattended: permission and undescribed dialogs are declined, never sent to the owner", async () => {
    const w = await load();
    assert.equal(w.routeDialog({ method: "select" }, { for: "owner", type: "permission" }, true), "decline");
    assert.equal(w.routeDialog({ method: "select" }, { type: "permission" }, true), "decline");
    assert.equal(w.routeDialog({ method: "confirm" }, undefined, true), "decline");
    assert.equal(w.routeDialog({ method: "confirm" }, { type: "question" }, true), "owner");
    assert.equal(w.routeDialog({ method: "input" }, { for: "owner", type: "tell" }, true), "owner");
    assert.equal(workerNobodyAsked({ PI_WORKER_MODE: "yolo" }), false, "only inside a worker task");
    assert.equal(workerNobodyAsked({ PI_WORKER_TASK: "ab12cd", PI_WORKER_MODE: "unattended" }), true);
    assert.equal(workerMode({ PI_WORKER_TASK: "ab12cd", PI_WORKER_MODE: "nonsense" }), "careful", "unknown means careful");
  });

  it("the server reads the mode /worker mode saved: default, a worker's own, careful when unsure", async () => {
    const w = await load();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "piw-home-"));
    try {
      assert.equal(w.readMode("pi", home), "careful", "careful until the person changes it");
      setMode("unattended", undefined, home);
      assert.equal(w.readMode("pi", home), "unattended");
      assert.equal(modeFor("claude", home), "unattended", "every worker follows the default");
      setMode("yolo", "claude", home);
      assert.equal(w.readMode("claude", home), "yolo", "a worker's own mode wins");
      assert.equal(w.readMode("pi", home), "unattended");
      clearMode("claude", home);
      assert.equal(w.readMode("claude", home), "unattended");
      rememberAlways("pi", ["outside:change a file outside the project"], home);
      assert.deepEqual([...alwaysFor("pi", home)], ["outside:change a file outside the project"]);
      assert.equal(forgetAlways("pi", home), 1);
      assert.equal(alwaysFor("pi", home).size, 0);
      fs.writeFileSync(workerConfigPath(home), "not json");
      assert.equal(w.readMode("pi", home), "careful", "a broken file means careful");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("decides per mode: hard things never, yolo inside the copy only, remembered answers count", () => {
    const f = (kind: Finding["kind"], what: string, extra: Partial<Finding> = {}): Finding => ({ kind, what, key: what, ...extra });
    const push = outwardCommand("git push origin main")[0]!;
    const sudo = dangerousCommand("sudo rm x", { cwd: "/p" })[0]!;
    const outside = f("outside", "change a file outside the project (/etc/x)");
    const wholeCopy = f("command", "delete the whole project", { inside: true });
    const web = f("web", "contact the network after reading web pages");
    const secret = f("secret", "read a file that can hold keys (.env)");
    const none = new Set<string>();
    for (const mode of ["careful", "unattended", "yolo"] as const) {
      assert.equal(workerDecision(push, mode, none), "block", `push in ${mode}`);
      assert.equal(workerDecision(sudo, mode, none), "block", `sudo in ${mode}`);
    }
    assert.equal(workerDecision(outside, "careful", none), "ask");
    assert.equal(workerDecision(outside, "unattended", none), "block");
    assert.equal(workerDecision(outside, "yolo", none), "block", "yolo stays inside the copy");
    assert.equal(workerDecision(wholeCopy, "yolo", none), "allow");
    assert.equal(workerDecision(web, "yolo", none), "allow");
    assert.equal(workerDecision(secret, "yolo", none), "block");
    const always = new Set([rememberKey(outside)]);
    assert.equal(rememberKey(outside), "outside:change a file outside the project", "the kind of action, not the one path");
    assert.equal(workerDecision(f("outside", "change a file outside the project (/tmp/other)"), "careful", always), "allow");
    assert.equal(workerDecision(f("outside", "change a file outside the project (/tmp/other)"), "unattended", always), "allow");
    assert.equal(workerDecision(push, "careful", new Set([rememberKey(push)])), "block", "always never unlocks a hard one");
  });

  it("turns the owner's text into the reply the dialog expects", async () => {
    const w = await load();
    assert.deepEqual(w.ownerReply({ method: "confirm" }, "Yes, go on"), { confirmed: true });
    assert.deepEqual(w.ownerReply({ method: "confirm" }, "yesterday"), { confirmed: false });
    assert.deepEqual(w.ownerReply({ method: "select", options: ["Red", "Green"] }, "green"), { value: "Green" });
    assert.deepEqual(w.ownerReply({ method: "select", options: ["Red", "Green"] }, "Allow"), { cancelled: true });
    assert.deepEqual(w.ownerReply({ method: "input" }, " blue "), { value: "blue" });
  });

  it("in worker tasks, the guard catches pushing and publishing", () => {
    for (const c of ["git push", "git -C ../x push origin main", "cd a && git push --force", "npm publish", "pnpm.cmd publish --access public", "docker push me/img", "gh pr create --fill", "cargo publish"]) {
      assert.ok(outwardCommand(c).length > 0, c);
    }
    for (const c of ["git commit -m push", "git status", "npm test", "gh pr view 3", "echo pushed"]) {
      assert.equal(outwardCommand(c).length, 0, c);
    }
  });

  it("calls a task done only when the report and the checks agree", async () => {
    const w = await load();
    const base = { report: { status: "done" }, gaveUp: [], lastRunGate: null, hardStop: false, exitedEarly: "", stopped: false };
    assert.equal(w.judge(base).status, "done");
    assert.equal(w.judge({ ...base, lastRunGate: "verify" }).status, "needs_person");
    assert.equal(w.judge({ ...base, gaveUp: ["[verify] Still failing"] }).status, "failed");
    assert.equal(w.judge({ ...base, report: null }).status, "needs_person");
    assert.equal(w.judge({ ...base, report: { status: "failed" } }).status, "failed");
  });

  it("splits JSON lines on LF only", async () => {
    const w = await load();
    const lines: string[] = [];
    const feed = w.lineSplitter((l: string) => lines.push(l));
    feed('{"a":"x y"}\r\n{"b"');
    feed(":1}\n");
    assert.deepEqual(lines, ['{"a":"x y"}', '{"b":1}']);
  });

  it("speaks MCP", async () => {
    const w = await load();
    const init = await w.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    assert.equal(init.result.serverInfo.name, "pi-worker");
    const list = await w.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.ok(list.result.tools.some((t: { name: string }) => t.name === "start_task"));
    assert.equal(await w.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
    const bad = await w.handleMessage({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "task_status", arguments: { id: "nope" } } });
    assert.equal(bad.result.isError, true);
  });

  it("runs a task end to end in its own worktree", async () => {
    const w = await load();
    const dir = repo();
    const asked: any[] = [];
    const t = w.startTask(
      { task: "Write the colour the owner wants to color.txt", repo: dir },
      {
        makeWorktree: (r: string, id: string) => {
          process.env.PI_WORKER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "piw-tasks-"));
          return w.makeWorktree(r, id);
        },
        spawnPi: (place: string) => spawn(process.execPath, [path.join(here, "fake-pi.fixture.mjs")], { cwd: place, stdio: ["pipe", "pipe", "pipe"] }),
        askPerson: async (q: any) => {
          asked.push(q);
          return { value: "Block" };
        },
      },
    );
    let status = await w.callTool("task_status", { id: t.id, wait_seconds: 10 });
    for (let i = 0; i < 5 && !/Question for you/.test(status); i++) status = await w.callTool("task_status", { id: t.id, wait_seconds: 5 });
    assert.match(status, /Question for you.*Blue or green\?/);
    assert.equal(asked.length, 1, "the permission question went to the person");
    assert.equal(asked[0].title, "Allow rm -rf build?");
    await assert.rejects(() => w.callTool("answer", { id: "nope", text: "x" }));
    await w.callTool("answer", { id: t.id, text: "green" });
    for (let i = 0; i < 10 && !t.finished; i++) await w.callTool("task_status", { id: t.id, wait_seconds: 2 });
    const result = await w.callTool("task_result", { id: t.id });
    assert.match(result, /^Task \w+: DONE/);
    assert.match(result, /verify sent Pi back to fix things 1×/);
    assert.match(result, /\+green/);
    assert.match(result, /blocked by the person|Nothing is committed/);
    assert.equal(fs.existsSync(path.join(dir, "color.txt")), false, "the repo itself is untouched");
    await new Promise((r) => t.child.exitCode !== null ? r(null) : t.child.once("exit", r));
    fs.rmSync(path.dirname(t.place), { recursive: true, force: true, maxRetries: 5 });
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("runs unattended: nobody is asked, and the result lists what was declined", async () => {
    const w = await load();
    const dir = repo();
    const asked: any[] = [];
    let spawnedMode: unknown;
    const t = w.startTask(
      { task: "Write the colour the owner wants to color.txt", repo: dir },
      {
        mode: "unattended",
        makeWorktree: (r: string, id: string) => {
          process.env.PI_WORKER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "piw-tasks-"));
          return w.makeWorktree(r, id);
        },
        spawnPi: (place: string, _id: string, _model: string, mode: string) => {
          spawnedMode = mode;
          return spawn(process.execPath, [path.join(here, "fake-pi.fixture.mjs")], { cwd: place, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, FAKE_PI_COMMIT: "1" } });
        },
        askPerson: async (q: any) => {
          asked.push(q);
          return { value: "Allow" };
        },
      },
    );
    assert.equal(spawnedMode, "unattended");
    let status = await w.callTool("task_status", { id: t.id, wait_seconds: 10 });
    for (let i = 0; i < 5 && !/Question for you/.test(status); i++) status = await w.callTool("task_status", { id: t.id, wait_seconds: 5 });
    assert.match(status, /unattended/);
    assert.equal(asked.length, 0, "nobody was asked");
    await w.callTool("answer", { id: t.id, text: "green" });
    for (let i = 0; i < 10 && !t.finished; i++) await w.callTool("task_status", { id: t.id, wait_seconds: 2 });
    const result = await w.callTool("task_result", { id: t.id });
    assert.match(result, /Blocked \(unattended mode: nobody was asked\):/);
    assert.match(result, /declined, nobody was there to answer: I'd like to delete the build folder/);
    assert.match(result, /Pi made 1 commit\(s\) on that branch/);
    assert.match(result, /\+green/, "committed work is in the diff");
    assert.doesNotMatch(result, /guard-log/, "the guard's log is not part of the work");
    await new Promise((r) => t.child.exitCode !== null ? r(null) : t.child.once("exit", r));
    fs.rmSync(path.dirname(t.place), { recursive: true, force: true, maxRetries: 5 });
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
});

