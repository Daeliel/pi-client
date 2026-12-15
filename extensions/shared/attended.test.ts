import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { someoneThere } from "./attended.ts";

describe("someoneThere", () => {
  it("a UI counts as someone there, unless an autopilot run is going on alone", () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attended-"));
    try {
      assert.equal(someoneThere({ hasUI: true, cwd }), true);
      assert.equal(someoneThere({ hasUI: false, cwd }), false);
      fs.mkdirSync(path.join(cwd, ".pi", "blueprint"), { recursive: true });
      const run = path.join(cwd, ".pi", "blueprint", "run.json");
      fs.writeFileSync(run, JSON.stringify({ status: "running" }));
      assert.equal(someoneThere({ hasUI: true, cwd }), false);
      fs.writeFileSync(run, JSON.stringify({ status: "paused" }));
      assert.equal(someoneThere({ hasUI: true, cwd }), true);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
