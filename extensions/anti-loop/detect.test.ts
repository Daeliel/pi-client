import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  extractStopInfo,
  isContextFull,
  findGhostToolCall,
  hasStuckPhrase,
  isOutputTruncated,
  isThinkingLoop,
  repeatedLineCount,
  stuckPhraseRepeatCount,
  toolFingerprint,
} from "./detect";

describe("toolFingerprint", () => {
  it("is stable across key order", () => {
    const a = toolFingerprint("bash", { command: "ls", cwd: "/tmp" });
    const b = toolFingerprint("bash", { cwd: "/tmp", command: "ls" });
    assert.equal(a, b);
  });

  it("differs when args differ", () => {
    const a = toolFingerprint("grep", { pattern: "foo" });
    const b = toolFingerprint("grep", { pattern: "bar" });
    assert.notEqual(a, b);
  });
});

describe("isOutputTruncated", () => {
  it("detects stopReason length", () => {
    assert.equal(isOutputTruncated({ stopReason: "length" }), true);
  });

  it("detects error message about max output tokens", () => {
    assert.equal(
      isOutputTruncated({
        stopReason: "error",
        errorMessage:
          "Model stopped because it reached the maximum output token limit. The response may be incomplete.",
      }),
      true,
    );
  });

  it("ignores normal stop", () => {
    assert.equal(isOutputTruncated({ stopReason: "stop" }), false);
  });
});

describe("stuck phrases", () => {
  it("detects stuck-in-a-loop", () => {
    assert.equal(hasStuckPhrase("I'm stuck in a loop. Let me try again."), true);
  });

  it("counts repeats", () => {
    const text =
      "I'm stuck in a loop. ... I'm stuck in a loop. ... I'm stuck in a loop.";
    assert.equal(stuckPhraseRepeatCount(text), 3);
  });
});

describe("thinking loops", () => {
  const cycle = [
    "Let me try to use a different port for the server:",
    "Actually, let me just try to kill all node processes and restart the server:",
    "No wait, I already tried that and it didn't work. Let me try a different approach.",
  ].join("\n");

  it("counts repeated plan lines", () => {
    const text = `${cycle}\n\n${cycle}\n\n${cycle}`;
    assert.ok(repeatedLineCount(text) >= 3);
  });

  it("detects the port/kill-node reasoning cycle", () => {
    const text = `${cycle}\n\n${cycle}\n\n${cycle}`;
    assert.equal(isThinkingLoop(text, 3), true);
  });

  it("a code draft with repeated structure is not a loop", () => {
    const item = [
      '              <span class="control-item control-keyboard">',
      '                <span class="control-keys"><kbd>Esc</kbd><kbd>P</kbd></span>',
      '                <span class="control-action">Pause</span>',
      "              </span>",
    ].join("\n");
    const draft = [
      "I need to modify the control legend CSS/HTML. I'll replace it with a structured version:",
      "",
      '            <div class="control-legend" aria-label="Controls">',
      item, item, item, item,
      "            </div>",
      "",
      "```",
      "  border: 1px solid rgba(105,244,207,.22); border-radius: 6px; padding: 2px 7px;",
      "  border: 1px solid rgba(105,244,207,.22); border-radius: 6px; padding: 2px 7px;",
      "  border: 1px solid rgba(105,244,207,.22); border-radius: 6px; padding: 2px 7px;",
      "```",
      "  .control-item { display: flex; align-items: center; gap: 7px; min-height: 28px; }",
      "  .control-item { display: flex; align-items: center; gap: 7px; min-height: 28px; }",
      "  .control-item { display: flex; align-items: center; gap: 7px; min-height: 28px; }",
      "const legend = document.querySelector('.control-legend') as HTMLElement",
      "const legend = document.querySelector('.control-legend') as HTMLElement",
      "const legend = document.querySelector('.control-legend') as HTMLElement",
    ].join("\n");
    assert.equal(isThinkingLoop(draft, 3), false);
  });

  it("plan lines cycling around a code draft still count", () => {
    const draft = '```\n<span class="control-item control-keyboard">\n```';
    const text = [cycle, draft, cycle, draft, cycle].join("\n");
    assert.equal(isThinkingLoop(text, 3), true);
  });

  it("ignores normal short reasoning", () => {
    assert.equal(
      isThinkingLoop(
        "I should read the server file next.\nThen restart once.\n",
        3,
      ),
      false,
    );
  });
});

describe("extractStopInfo", () => {
  it("reads assistant stop fields", () => {
    const info = extractStopInfo({
      role: "assistant",
      stopReason: "length",
      errorMessage: "truncated",
    });
    assert.equal(info.stopReason, "length");
    assert.equal(info.errorMessage, "truncated");
  });
});

describe("findGhostToolCall", () => {
  const hermesThinking = {
    role: "assistant",
    stopReason: "stop",
    content: [
      {
        type: "thinking",
        thinking: `Let me check the server:\n\n<tool_call>\n<function=bash>\n<parameter=command>\ngrep -A10 "api/weight" server.mjs\n</parameter>\n</function>\n</tool_call>`,
      },
    ],
  };

  it("detects Hermes XML in thinking with no native toolCall", () => {
    const ghost = findGhostToolCall(hermesThinking);
    assert.ok(ghost);
    assert.equal(ghost.toolName, "bash");
  });

  it("ignores when a real toolCall block exists", () => {
    const msg = {
      role: "assistant",
      stopReason: "toolUse",
      content: [
        {
          type: "thinking",
          thinking: `<tool_call>\n<function=bash>\n</function>\n</tool_call>`,
        },
        {
          type: "toolCall",
          id: "1",
          name: "bash",
          arguments: { command: "ls" },
        },
      ],
    };
    assert.equal(findGhostToolCall(msg), null);
  });

  it("detects JSON-style tool_call name in text", () => {
    const msg = {
      role: "assistant",
      stopReason: "stop",
      content: [
        {
          type: "text",
          text: `<tool_call>\n{"name": "read", "arguments": {"path": "a.ts"}}\n</tool_call>`,
        },
      ],
    };
    const ghost = findGhostToolCall(msg);
    assert.ok(ghost);
    assert.equal(ghost.toolName, "read");
  });

  it("ignores assistant text without tool_call tags", () => {
    assert.equal(
      findGhostToolCall({
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "No tools here." }],
      }),
      null,
    );
  });

  it("detects <function_call> and [TOOL_CALLS] wrappers", () => {
    for (const text of [
      `<function_call>{"name": "bash", "arguments": {"command": "ls"}}</function_call>`,
      `[TOOL_CALLS] [{"name": "edit", "arguments": {"path": "a.ts"}}]`,
    ]) {
      const ghost = findGhostToolCall({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] });
      assert.ok(ghost, text);
    }
  });

  it("detects a bare JSON call only when it names a real tool", () => {
    const msg = {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: 'I will call {"name": "read", "arguments": {"path": "a.ts"}} now.' }],
    };
    assert.equal(findGhostToolCall(msg)?.toolName, undefined);
    assert.equal(findGhostToolCall(msg, ["read", "bash"])?.toolName, "read");
    assert.equal(findGhostToolCall(msg, ["bash"]), null, "unknown names are ordinary JSON");
  });
});

describe("context full", () => {
  const reply = (output: number, input: number, cacheRead = 0) => ({ role: "assistant", stopReason: "length", usage: { input, output, cacheRead, cacheWrite: 0 } });
  it("a one-token reply with the window nearly full is no room, not truncation", () => {
    // From a real session: 32K window, 28,569 tokens in, 1 token out.
    assert.equal(isContextFull(reply(1, 98, 28_565), 32_768), true);
    assert.equal(isContextFull(reply(1, 28_569), 32_768), true);
  });
  it("a long reply cut at the output limit, or a short context, is not", () => {
    assert.equal(isContextFull(reply(8192, 28_000), 32_768), false);
    assert.equal(isContextFull(reply(1, 9_000), 32_768), false);
    assert.equal(isContextFull({ ...reply(1, 30_000), stopReason: "stop" }, 32_768), false);
    assert.equal(isContextFull(reply(1, 30_000), 0), false);
  });
});
