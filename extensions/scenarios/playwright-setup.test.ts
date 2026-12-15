import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_CONFIG } from "./config.ts";
import { ensurePlaywrightProjectDeps, packageNameFor } from "./engine.ts";

/** Stands in for npm and npx: records each command; installs write what npm would. Nothing is downloaded. */
function fakeRun(opts: { failInstall?: boolean; failBrowser?: boolean } = {}) {
  const commands: string[] = [];
  const run = async (command: string, o: { cwd: string }) => {
    commands.push(command);
    if (command.startsWith("npm install")) {
      if (opts.failInstall) return { code: 1, out: "npm ERR! network" };
      const dir = path.join(o.cwd, "node_modules", "@playwright", "test");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@playwright/test" }));
      if (command.includes("-D")) {
        const pkg = JSON.parse(fs.readFileSync(path.join(o.cwd, "package.json"), "utf8"));
        pkg.devDependencies = { "@playwright/test": "^1.65.2" };
        fs.writeFileSync(path.join(o.cwd, "package.json"), JSON.stringify(pkg));
      }
      return { code: 0, out: "added 3 packages" };
    }
    if (command.includes("playwright install")) {
      return opts.failBrowser ? { code: 1, out: "ECONNRESET" } : { code: 0, out: "Downloading Chromium 140 - 170 MiB" };
    }
    return { code: 1, out: "unexpected" };
  };
  return { commands, run };
}

function project(files: Record<string, string> = {}): string {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pwdeps-"));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
    fs.writeFileSync(path.join(cwd, rel), text);
  }
  return cwd;
}

function yesAsker() {
  const asked: string[] = [];
  return { asked, asker: { hasUI: true, ui: { confirm: async (_t: string, m: string) => { asked.push(m); return true; } } } };
}

const PKG = { "package.json": JSON.stringify({ name: "x" }) };
const BROWSER = "npx --no-install playwright install chromium";

describe("Playwright for a project: once, and then it works", () => {
  it("in chat: one yes installs the package and its browser; nothing is asked or installed again", async () => {
    const cwd = project(PKG);
    try {
      const { asked, asker } = yesAsker();
      const f = fakeRun();
      const note = await ensurePlaywrightProjectDeps(cwd, DEFAULT_CONFIG, asker, f.run);
      assert.equal(asked.length, 1);
      assert.match(asked[0]!, /with the browser it drives/);
      assert.deepEqual(f.commands, ["npm install -D @playwright/test", BROWSER]);
      assert.match(note ?? "", /^installed @playwright\/test in the project; installed the browser/);
      assert.equal(await ensurePlaywrightProjectDeps(cwd, DEFAULT_CONFIG, asker, f.run), null);
      assert.equal(asked.length, 1);
      assert.equal(f.commands.length, 2);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("no package.json (the app in a subfolder, or not a Node project): a minimal one is made, and the question says so", async () => {
    const cwd = project({ "web/package.json": JSON.stringify({ name: "web" }) });
    try {
      const { asked, asker } = yesAsker();
      const note = await ensurePlaywrightProjectDeps(cwd, DEFAULT_CONFIG, asker, fakeRun().run);
      assert.match(asked[0] ?? "", /no package\.json yet, so a minimal one is created/);
      const pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
      assert.equal(pkg.private, true);
      assert.equal(pkg.name, packageNameFor(cwd));
      assert.match(note ?? "", /with a new minimal package\.json/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("during autopilot nothing is asked: a question would stop the run", async () => {
    const cwd = project({ ...PKG, ".pi/blueprint/run.json": JSON.stringify({ status: "running" }) });
    try {
      let asked = 0;
      const asker = { hasUI: true, ui: { confirm: async () => { asked++; return false; } } };
      const f = fakeRun();
      const note = await ensurePlaywrightProjectDeps(cwd, DEFAULT_CONFIG, asker, f.run);
      assert.equal(asked, 0);
      assert.deepEqual(f.commands, ["npm install -D @playwright/test", BROWSER]);
      assert.match(note ?? "", /autopilot is running, so it was not asked/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("already in node_modules, listed or not: no question, only the browser is made sure of", async () => {
    const cwd = project({ ...PKG, "node_modules/@playwright/test/package.json": "{}" });
    try {
      const { asked, asker } = yesAsker();
      const f = fakeRun();
      await ensurePlaywrightProjectDeps(cwd, DEFAULT_CONFIG, asker, f.run);
      assert.equal(asked.length, 0);
      assert.deepEqual(f.commands, [BROWSER]);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("listed but not installed (a fresh clone): npm install, no question", async () => {
    const cwd = project({ "package.json": JSON.stringify({ name: "x", devDependencies: { "@playwright/test": "^1" } }) });
    try {
      const { asked, asker } = yesAsker();
      const f = fakeRun();
      await ensurePlaywrightProjectDeps(cwd, DEFAULT_CONFIG, asker, f.run);
      assert.equal(asked.length, 0);
      assert.deepEqual(f.commands, ["npm install", BROWSER]);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("a failed install is told once, with no workaround, and not tried or asked again this session", async () => {
    const cwd = project(PKG);
    try {
      const { asked, asker } = yesAsker();
      const f = fakeRun({ failInstall: true });
      const first = await ensurePlaywrightProjectDeps(cwd, DEFAULT_CONFIG, asker, f.run);
      assert.match(first ?? "", /npm install -D @playwright\/test failed: npm ERR! network/);
      assert.match(first ?? "", /Do not install or link it another way/);
      assert.equal(await ensurePlaywrightProjectDeps(cwd, DEFAULT_CONFIG, asker, f.run), first);
      assert.equal(asked.length, 1);
      assert.equal(f.commands.length, 1);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("a browser that cannot be fetched is told once, too", async () => {
    const cwd = project({ ...PKG, "node_modules/@playwright/test/package.json": "{}" });
    try {
      const f = fakeRun({ failBrowser: true });
      const first = await ensurePlaywrightProjectDeps(cwd, DEFAULT_CONFIG, undefined, f.run);
      assert.match(first ?? "", /browser for this project's Playwright could not be installed .*ECONNRESET/);
      assert.equal(await ensurePlaywrightProjectDeps(cwd, DEFAULT_CONFIG, undefined, f.run), first);
      assert.equal(f.commands.length, 1);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("after a no, the model is told not to work around it, and nothing runs", async () => {
    const cwd = project(PKG);
    try {
      const f = fakeRun();
      const note = await ensurePlaywrightProjectDeps(cwd, { ...DEFAULT_CONFIG, installPlaywright: "never" }, undefined, f.run);
      assert.match(note ?? "", /until the user runs: npm install -D @playwright\/test, then npx playwright install chromium/);
      assert.match(note ?? "", /Do not install or link it another way/);
      assert.equal(f.commands.length, 0);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("package names npm accepts, from any folder name", () => {
    assert.equal(packageNameFor("D:/AIProjects/Boulderdash Qwen4 (copy)"), "boulderdash-qwen4-copy");
    assert.equal(packageNameFor("/x/.hidden"), "hidden");
  });
});
