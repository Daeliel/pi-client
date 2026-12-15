import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { answersText, loadedText, mentionsAskingModels, splitSpec } from "./ask.ts";

describe("ask the loaded models", () => {
  it("is offered when a request is about other models answering", () => {
    for (const t of ["ask the other models what they think", "which models are loaded?", "get a second opinion on this", "compare models on this prompt", "what do the loaded models say"]) {
      assert.ok(mentionsAskingModels(t), t);
    }
    for (const t of ["fix the data models in user.ts", "the model is slow", "add a field to the Order model"]) {
      assert.ok(!mentionsAskingModels(t), t);
    }
  });

  it("reads provider/id", () => {
    assert.deepEqual(splitSpec("lab/gemma-4-31b-it-gguf-q8"), { provider: "lab", id: "gemma-4-31b-it-gguf-q8" });
    assert.deepEqual(splitSpec("lmstudio/org/model-7b"), { provider: "lmstudio", id: "org/model-7b" });
    assert.equal(splitSpec("gemma"), null);
    assert.equal(splitSpec("lab/"), null);
  });

  it("lists what is loaded and shows each answer under its model", () => {
    const list = loadedText([{ spec: "lab/ergo", eyes: false }, { spec: "lab/gemma", eyes: true }], ["box (timed out)"]);
    assert.match(list, /lab\/ergo\n {2}lab\/gemma \(reads images for another model\)\n {2}unreachable: box \(timed out\)/);
    assert.match(loadedText([]), /none — no model is loaded/);
    const out = answersText("Is 7 prime?", [
      { spec: "lab/ergo", ok: true, text: "Yes.", seconds: 3 },
      { spec: "lab/gemma", ok: false, text: "", error: "timed out", seconds: 90 },
    ]);
    assert.match(out, /^Asked 2 model\(s\): "Is 7 prime\?" — 1 answered\./);
    assert.match(out, /=== lab\/ergo \(3 s\)\nYes\./);
    assert.match(out, /=== lab\/gemma: no answer \(timed out, after 90 s\)/);
  });
});
