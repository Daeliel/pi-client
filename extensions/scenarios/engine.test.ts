import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_CONFIG } from "./config.ts";
import { ensurePlaywrightProjectDeps, formatScenarioProgress, markPlaywrightAdded, runnerForKind, runScenarios, type ScenarioProgress } from "./engine.ts";
import type { ScenarioDefinition } from "./types.ts";

describe("runScenarios progress", () => {
  it("reports each scenario before it runs, with the tally so far", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-engine-"));
    try {
      fs.mkdirSync(path.join(cwd, ".pi/scenarios"), { recursive: true });
      fs.writeFileSync(path.join(cwd, ".pi/scenarios/ok.js"), "process.exit(0);\n");
      fs.writeFileSync(path.join(cwd, ".pi/scenarios/bad.js"), "process.exit(1);\n");
      const scenarios: ScenarioDefinition[] = [
        { id: "bad", title: "bad", steps: "s", testFile: ".pi/scenarios/bad.js", kind: "script" },
        { id: "ok", title: "ok", steps: "s", testFile: ".pi/scenarios/ok.js", kind: "script" },
      ];
      const config = { ...DEFAULT_CONFIG, script: { command: "node {files}", probe: "node --version" } };

      const seen: ScenarioProgress[] = [];
      await runScenarios(cwd, scenarios, config, undefined, undefined, (p) => seen.push(p));

      assert.deepEqual(
        seen.map(formatScenarioProgress),
        ["Scenario 1/2: bad", "Scenario 2/2: ok (0 passed, 1 failed)"],
      );
    } finally {
      try {
        fs.rmSync(cwd, { recursive: true, force: true });
      } catch {
        // Windows may hold the dir briefly; leftovers in tmp are harmless.
      }
    }
  });
});

describe("script runner by spec language", () => {
  it("runs a JavaScript or TypeScript script spec with node --test under the default runner", () => {
    for (const f of [".pi/scenarios/cli.spec.ts", "a.test.mjs", "b.js", "c.cjs", "d.mts"]) {
      assert.equal(runnerForKind(DEFAULT_CONFIG, "script", f).command, "node --test {files}", f);
    }
  });

  it("keeps python for a .py spec and keeps a runner the user configured", () => {
    assert.equal(runnerForKind(DEFAULT_CONFIG, "script", "check.py").command, DEFAULT_CONFIG.script.command);
    const custom = { ...DEFAULT_CONFIG, script: { enabled: true, command: "bun test {files}", probe: "bun --version" } };
    assert.equal(runnerForKind(custom, "script", "cli.spec.ts").command, "bun test {files}");
  });

  it("keeps a disabled default runner disabled", () => {
    const off = { ...DEFAULT_CONFIG, script: { ...DEFAULT_CONFIG.script, enabled: false } };
    assert.equal(runnerForKind(off, "script", "cli.spec.ts").enabled, false);
  });
});

describe("Playwright for a project", () => {
  it("does not ask or install again once it was added and then removed", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pwdeps-"));
    try {
      const pkg = path.join(cwd, "package.json");
      fs.writeFileSync(pkg, JSON.stringify({ name: "x", devDependencies: { "@playwright/test": "^1" } }));
      // Simulate the earlier yes and install: mark it added, then the dependency disappears.
      markPlaywrightAdded(cwd);
      fs.writeFileSync(pkg, JSON.stringify({ name: "x" }));
      let asked = 0;
      const asker = { hasUI: true, ui: { confirm: async () => { asked++; return true; } } };
      const note = await ensurePlaywrightProjectDeps(cwd, DEFAULT_CONFIG, asker);
      assert.equal(asked, 0);
      assert.match(note ?? "", /removed from package\.json/);
      assert.match(note ?? "", /kind "script"/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
