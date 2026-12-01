import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { wordCompletions } from "./completions";

describe("command suggestions", () => {
  const complete = wordCompletions({
    strict: { description: "ask before every change", next: { on: "this session", off: "back" } },
    log: { description: "what happened" },
  });

  it("offers every first word, then narrows as you type", () => {
    assert.deepEqual(complete("")?.map((c) => c.value), ["strict ", "log"]);
    assert.deepEqual(complete("st")?.map((c) => c.label), ["strict"]);
    assert.equal(complete("x"), null);
  });

  it("offers the words that may follow, as the whole argument line", () => {
    assert.deepEqual(complete("strict ")?.map((c) => c.value), ["strict on", "strict off"]);
    assert.deepEqual(complete("strict of")?.map((c) => c.value), ["strict off"]);
    assert.equal(complete("log 5"), null);
  });
});
