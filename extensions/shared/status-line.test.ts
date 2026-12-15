import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { separated } from "./status-line.ts";

describe("status line parts", () => {
  it("every part after the first, in key order, starts with a dot", () => {
    const shown = separated(new Map([["polish", "polish: standard (auto)"], ["autopilot", "autopilot: R-11 · effort: Standard"]]));
    assert.deepEqual([...shown], [
      ["autopilot", "autopilot: R-11 · effort: Standard"],
      ["polish", "· polish: standard (auto)"],
    ]);
    assert.deepEqual([...separated(new Map([["polish", "polish: standard"]]))], [["polish", "polish: standard"]]);
  });
});
