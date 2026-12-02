import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { budgetDecision, parseBudget } from "./budget.ts";
import { slugify } from "./checkpoints.ts";
import { buildFinishCheck } from "./procedure.ts";
import { kindFor } from "./evidence.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BlueprintItem } from "../plan/blueprint.ts";

describe("budget", () => {
  const base = { usedMinutes: 0, budgetMinutes: 180, finished: 0, open: 5, replanAt: -1 };

  it("no limit always goes; an exhausted budget stops", () => {
    assert.equal(budgetDecision({ ...base, budgetMinutes: null, usedMinutes: 9999 }), "go");
    assert.equal(budgetDecision({ ...base, usedMinutes: 180 }), "stop");
  });

  it("stops at a boundary when not even half an average item fits", () => {
    // 4 items in 160 min = 40 min each; 15 min left < 20.
    assert.equal(budgetDecision({ ...base, usedMinutes: 165, finished: 4, open: 1 }), "stop");
    assert.equal(budgetDecision({ ...base, usedMinutes: 150, finished: 4, open: 1 }), "go");
  });

  it("asks for a re-plan once per finished item when the pace will not fit", () => {
    // 2 items in 60 min = 30 each; 5 open = 150 min > 120 left × 1.1.
    const behind = { ...base, usedMinutes: 60, finished: 2, open: 5 };
    assert.equal(budgetDecision(behind), "replan");
    assert.equal(budgetDecision({ ...behind, replanAt: 2 }), "go", "already asked at this count");
    assert.equal(budgetDecision({ ...behind, open: 3 }), "go", "3 × 30 fits in 120");
    assert.equal(budgetDecision({ ...base, usedMinutes: 30 }), "go", "no pace before the first item");
  });

  it("parses budgets", () => {
    assert.equal(parseBudget("90"), 90);
    assert.equal(parseBudget("90m"), 90);
    assert.equal(parseBudget("1.5h"), 90);
    assert.equal(parseBudget("2:30"), 150);
    assert.equal(parseBudget(""), null);
    assert.equal(parseBudget("soon"), "invalid");
  });
});

describe("checkpoint branch names", () => {
  it("keeps whole words", () => {
    assert.equal(slugify("Make a.app say fixed and b.app record the second step"), "make-a-app-say-fixed-and-b-app-record");
    assert.equal(slugify("!!!"), "run");
  });
});

describe("finish_autopilot with items still open", () => {
  const open = [
    { id: "R-02", mark: " ", tier: "v1", title: "Streak rule", proves: "verify", fields: {}, line: 3 },
    { id: "R-03", mark: " ", tier: "v1", title: "add command", proves: "verify", fields: {}, line: 4 },
  ] as BlueprintItem[];

  it("tells a model that built ahead to stop so the current item can be proven", () => {
    const text = buildFinishCheck(open, "R-01");
    assert.match(text, /R-02 Streak rule/);
    assert.match(text, /You are building R-01\. If its work is in place, stop now/);
    assert.match(text, /ticked when you stop/);
    assert.doesNotMatch(text, /Continue with the first one/);
  });

  it("with no item in progress, still says to stop for the next one", () => {
    assert.match(buildFinishCheck(open), /Stop now: end your turn/);
  });
});

describe("how an item's spec is run", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-kind-"));
  const spec = (name: string, text: string) => {
    fs.writeFileSync(path.join(dir, name), text);
    return name;
  };

  it("a node:test spec for a command-line tool is a script spec, not a browser test", () => {
    const f = spec("cli.spec.ts", `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("add", () => assert.ok(true));\n`);
    assert.equal(kindFor(dir, f), "script");
  });

  it("a Playwright spec is a browser test, also through a helper of its own", () => {
    assert.equal(kindFor(dir, spec("a.spec.ts", `import { test, expect } from "@playwright/test";\n`)), "web");
    assert.equal(kindFor(dir, spec("b.spec.ts", `import { test } from "./helpers/fixtures";\ntest("x", async ({ page }) => { await page.goto("/"); });\n`)), "web");
  });

  it("python: a .test.py spec is an API test; a spec not written yet stays a browser test", () => {
    assert.equal(kindFor(dir, "health.test.py"), "api");
    assert.equal(kindFor(dir, "missing.spec.ts"), "web");
  });
});
