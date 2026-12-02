import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { answerBudget, THINKING_ROOM } from "./model-complete.ts";

describe("one-shot answer budget", () => {
  it("a model that does not think gets the answer's size", () => {
    assert.equal(answerBudget({ reasoning: false, maxTokens: 32768 }, 600), 600);
  });

  it("a thinking model gets room to think before it answers", () => {
    assert.equal(answerBudget({ reasoning: true, maxTokens: 32768 }, 600), 600 + THINKING_ROOM);
  });

  it("never past the model's own output limit, never below the answer", () => {
    assert.equal(answerBudget({ reasoning: true, maxTokens: 4096 }, 600), 4096);
    assert.equal(answerBudget({ reasoning: true, maxTokens: 300 }, 600), 600);
    assert.equal(answerBudget({ reasoning: true }, 600), 600 + THINKING_ROOM);
  });
});
