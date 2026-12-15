import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_CONFIG } from "./config";
import { keepFailureArtifacts, repointArtifactPaths, testResultsDir } from "./vision";

function project() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-"));
  const config = { ...DEFAULT_CONFIG };
  const results = testResultsDir(cwd, config);
  const run = path.join(results, "gameflow-Play-generated-journey-chromium");
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(path.join(run, "test-failed-1.png"), "png");
  fs.writeFileSync(path.join(run, "error-context.md"), "# Page snapshot\n- heading \"Game over\"");
  return { cwd, config, results };
}

describe("scenarios: a failed scenario's evidence survives the next run", () => {
  it("is copied out of test-results, with its screenshot and Playwright's error context", () => {
    const { cwd, config, results } = project();
    const kept = keepFailureArtifacts(cwd, config, "gameflow journey", true)!;
    assert.equal(kept.dir, ".pi/scenarios/failures/gameflow-journey");
    assert.equal(kept.screenshots.length, 1);
    assert.match(kept.errorContext ?? "", /Game over/);
    // The next scenario's run empties test-results: the copy stays.
    fs.rmSync(results, { recursive: true, force: true });
    assert.ok(fs.existsSync(path.join(cwd, kept.dir, "gameflow-Play-generated-journey-chromium", "error-context.md")));
  });

  it("paths in Playwright's output point at the copy, whichever slashes it used", () => {
    const { cwd, config, results } = project();
    const out = [
      "attachment #1: screenshot (image/png) .pi\\test-results\\gameflow-x\\test-failed-1.png",
      "attachment #2: error-context (text/markdown) .pi/test-results/gameflow-x/error-context.md",
      `absolute: ${path.join(results, "gameflow-x", "trace.zip")}`,
    ].join("\n");
    const fixed = repointArtifactPaths(out, cwd, config, ".pi/scenarios/failures/gameflow");
    assert.doesNotMatch(fixed, /test-results/);
    assert.equal(fixed.match(/\.pi\/scenarios\/failures\/gameflow/g)?.length, 3);
  });

  it("a scenario that passes drops its old evidence; nothing written, nothing kept", () => {
    const { cwd, config } = project();
    const kept = keepFailureArtifacts(cwd, config, "flow", true)!;
    assert.equal(keepFailureArtifacts(cwd, config, "flow", false), null);
    assert.ok(!fs.existsSync(path.join(cwd, kept.dir)));
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-none-"));
    assert.equal(keepFailureArtifacts(empty, config, "flow", true), null);
  });
});
