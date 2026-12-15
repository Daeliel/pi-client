import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import antiLoopExt from "../extensions/anti-loop/index";
import { call, createHarness, fauxAssistantMessage, fauxText, fauxThinking, reply, seenBy, writeProjectConfig } from "./harness";

const truncated = (text = "Let me think about this very long plan") =>
  fauxAssistantMessage(text, { stopReason: "length" });

describe("anti-loop", () => {
  it("hard-stops a model that keeps getting truncated", async () => {
    const h = await createHarness({ extensions: [antiLoopExt] });
    try {
      h.faux.setResponses([truncated(), truncated(), truncated(), truncated(), truncated(), truncated()]);
      await h.session.prompt("do the thing");
      // 1 original + maxRecoveries (2) continuations, then the hard stop.
      assert.equal(h.calls(), 3);
    } finally {
      h.dispose();
    }
  });

  it("hard-stops a model whose thinking keeps looping, and one whose replies keep running away", async () => {
    const loop = "I should try another port and restart the dev server again\n".repeat(6);
    const h = await createHarness({ extensions: [antiLoopExt], files: { "a.js": "a" } });
    try {
      h.faux.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage([fauxThinking(loop), fauxText("trying")])));
      await h.session.prompt("start the app");
      await h.settle();
      // 1 original + maxRecoveries (2) steered runs, then the hard stop — not all 8.
      assert.equal(h.calls(), 3);
    } finally {
      h.dispose();
    }

    const h2 = await createHarness({ extensions: [antiLoopExt] });
    try {
      const runaway = "The journey failed. " + "✗ ".repeat(6000);
      h2.faux.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage(runaway)));
      await h2.session.prompt("fix the journey");
      await h2.settle();
      assert.equal(h2.calls(), 3);
    } finally {
      h2.dispose();
    }
  });

  it("exploring code (many reads that find things) is not called stuck; calls that find nothing are", async () => {
    const files: Record<string, string> = {};
    for (let i = 1; i <= 8; i++) files[`src/m${i}.js`] = `export const m${i} = ${i};`;
    const notices: string[] = [];
    const ui = { notify: ((msg: string) => notices.push(msg)) as never };

    const h = await createHarness({ extensions: [antiLoopExt], files, ui });
    try {
      h.faux.setResponses([
        ...Object.keys(files).map((p) => call("read", { path: p })), // 8 different reads, all productive
        call("write", { path: "src/layout.js", content: "export const posOf = () => 0;" }),
        reply("extracted the layout"),
        reply("unused"),
      ]);
      await h.session.prompt("check how the player selects movement on the chart");
      assert.deepEqual(notices.filter((n) => n.startsWith("Anti-loop")), [], notices.join(" | "));
    } finally {
      h.dispose();
    }

    const h2 = await createHarness({ extensions: [antiLoopExt], ui });
    notices.length = 0;
    try {
      h2.faux.setResponses([
        ...[1, 2, 3, 4, 5].map((i) => call("read", { path: `missing-${i}.js` })), // 5 calls that find nothing
        reply("hmm"),
        reply("unused"),
      ]);
      await h2.session.prompt("find the bug");
      assert.equal(notices.filter((n) => /Anti-loop: 5 calls found nothing and no edits yet/.test(n)).length, 1, notices.join(" | "));
    } finally {
      h2.dispose();
    }
  });

  it("blocks the same read repeated without edits, even when calls alternate", async () => {
    const h = await createHarness({
      extensions: [antiLoopExt],
      files: { "a.js": "a", "b.js": "b" },
    });
    try {
      h.faux.setResponses([
        call("read", { path: "a.js" }),
        call("read", { path: "b.js" }),
        call("read", { path: "a.js" }),
        call("read", { path: "b.js" }),
        call("read", { path: "a.js" }),
        reply("ok"),
        reply("ok"),
        reply("ok"),
      ]);
      await h.session.prompt("look around");
      const toolResults = h.session.messages.filter((m) => m.role === "toolResult");
      const blocked = toolResults.filter((m) => JSON.stringify(m.content).includes("ANTI-LOOP"));
      assert.equal(blocked.length, 1, "third identical read of a.js should be blocked");
    } finally {
      h.dispose();
    }
  });

  it("the same call that brings back something new is not a loop; the same result is", async () => {
    let run = 0;
    const tools = (pi: ExtensionAPI) => {
      pi.registerTool({
        name: "shoot",
        label: "Shoot",
        description: "Rewrite shot.txt (like a test run taking a new screenshot).",
        parameters: Type.Object({}),
        async execute(_id, _p, _s, _u, ctx) {
          fs.writeFileSync(path.join(ctx.cwd, "shot.txt"), `frame ${++run}`);
          return { content: [{ type: "text", text: `saved frame ${run}` }], details: {} };
        },
      });
      pi.registerTool({
        name: "suite",
        label: "Suite",
        description: "A deterministic test run whose output only differs in timing.",
        parameters: Type.Object({}),
        async execute() {
          return { content: [{ type: "text", text: `12 passed (${(1 + Math.random()).toFixed(1)}m)` }], details: {} };
        },
      });
    };
    const h = await createHarness({ extensions: [tools, antiLoopExt], files: { "shot.txt": "frame 0" } });
    try {
      h.faux.setResponses([
        call("read", { path: "shot.txt" }),
        call("shoot", {}),
        call("read", { path: "shot.txt" }),
        call("shoot", {}),
        call("read", { path: "shot.txt" }),
        call("shoot", {}),
        call("read", { path: "shot.txt" }),
        call("suite", {}),
        call("suite", {}),
        call("suite", {}),
        reply("ok"),
        reply("ok"),
        reply("ok"),
      ]);
      await h.session.prompt("tune the look");
      const results = h.session.messages.filter((m) => m.role === "toolResult") as Array<{ toolName: string; content: unknown }>;
      const blocked = results.filter((m) => JSON.stringify(m.content).includes("ANTI-LOOP"));
      assert.deepEqual(blocked.map((m) => m.toolName), ["suite"], "reads of a regenerated file pass; the third same-result suite run is blocked");
    } finally {
      h.dispose();
    }
  });

  it("aborts a thinking loop and the recovery steer reaches the model", async () => {
    const h = await createHarness({ extensions: [antiLoopExt], files: { "a.js": "a" } });
    try {
      const loop = "I should try another port and restart the dev server again\n".repeat(6);
      let after = "";
      h.faux.setResponses([
        fauxAssistantMessage([fauxThinking(loop), fauxText("trying")]),
        (context) => {
          after = JSON.stringify((seenBy(context).last as { content?: unknown } | undefined)?.content ?? "");
          return reply("blocked: the port is taken");
        },
        reply("unused"),
      ]);
      await h.session.prompt("start the app");
      await h.settle();
      assert.match(after, /Your thinking is looping/, "the steer is delivered after the abort, not left queued");
      assert.equal(h.faux.getPendingResponseCount(), 1);
    } finally {
      h.dispose();
    }
  });

  it("a reply that runs away is not told to continue, and the model no longer sees the repeated part", async () => {
    const h = await createHarness({ extensions: [antiLoopExt] });
    try {
      const runaway = "<think>The journey failed at the relic pickup. Is the walk helper overshooting? " + "✗ ".repeat(6000);
      let seen = "";
      h.faux.setResponses([
        fauxAssistantMessage(runaway, { stopReason: "length" }),
        (context) => {
          seen = JSON.stringify(context.messages ?? []);
          return reply("Reverting the time scale.");
        },
        reply("unused"),
      ]);
      await h.session.prompt("fix the journey");
      await h.settle();
      assert.match(seen, /Your last reply ran away/);
      assert.doesNotMatch(seen, /Continue from where you stopped/);
      assert.match(seen, /relic pickup/, "what it reasoned before the run stays");
      assert.match(seen, /characters of repeated output removed/);
      assert.ok(!seen.includes("✗ ".repeat(500)), "the run itself is gone");
    } finally {
      h.dispose();
    }
  });

  it("an earlier runaway in the session is cleaned before every request", async () => {
    const h = await createHarness({ extensions: [antiLoopExt] });
    try {
      let seen = "";
      h.faux.setResponses([
        reply("Checking the minimap. " + "Hmm — the plan view or the iso view? ".repeat(400)),
        (context) => {
          seen = JSON.stringify(context.messages ?? []);
          return reply("ok");
        },
        reply("unused"),
      ]);
      await h.session.prompt("check M-02");
      await h.settle();
      await h.session.prompt("go on");
      assert.match(seen, /Checking the minimap/);
      const asked = seen.split("the plan view or the iso view?").length - 1;
      assert.ok(asked >= 1 && asked <= 6, `the repeated question is cut (${asked} left of 400)`);
    } finally {
      h.dispose();
    }
  });

  it("does not hard-stop when each recovery is followed by real progress", async () => {
    const h = await createHarness({ extensions: [antiLoopExt] });
    try {
      h.faux.setResponses([
        truncated(),
        call("write", { path: "one.js", content: "1" }),
        truncated(),
        call("write", { path: "two.js", content: "2" }),
        truncated(),
        call("write", { path: "three.js", content: "3" }),
        reply("done"),
      ]);
      await h.session.prompt("write three files");
      assert.equal(h.faux.getPendingResponseCount(), 0, "all scripted steps should run");
    } finally {
      h.dispose();
    }
  });
});

describe("anti-loop user-help trigger", () => {
  it("lets ordinary mid-run steering through without aborting", async () => {
    const h = await createHarness({ extensions: [antiLoopExt], files: { "a.js": "a" } });
    try {
      let nextSystem = "";
      h.faux.setResponses([
        () => {
          void h.session.prompt("also make the button blue", { streamingBehavior: "steer" });
          return call("read", { path: "a.js" });
        },
        reply("done, and the button is blue"),
        (context) => {
          nextSystem = seenBy(context).systemPrompt;
          return reply("next");
        },
      ]);
      await h.session.prompt("tweak the page");
      await h.settle();
      const aborted = h.session.messages.filter((m) => m.role === "assistant" && m.stopReason === "aborted");
      assert.equal(aborted.length, 0, "the in-flight response must not be aborted");
      assert.ok(h.userMessages().includes("also make the button blue"), "steer delivered");
      await h.session.prompt("next task");
      assert.doesNotMatch(nextSystem, /Anti-loop: user-help/, "no user-help for plain steering");
    } finally {
      h.dispose();
    }
  });

  it("in user-help, a message typed mid-run stops the run and is answered — not dropped", async () => {
    const h = await createHarness({ extensions: [antiLoopExt], files: { "a.js": "a" } });
    try {
      await h.session.prompt("/stuck");
      await h.settle(); // newer Pi returns from a command before the turn it started is over
      let answered = "";
      h.faux.setResponses([
        () => {
          void h.session.prompt("looks good", { streamingBehavior: "steer" });
          return call("read", { path: "a.js" }); // reading only: user-help is still on
        },
        (context) => {
          answered = JSON.stringify((seenBy(context).last as { content?: unknown } | undefined)?.content ?? "");
          return reply("Great — done.");
        },
        reply("unused"),
      ]);
      await h.session.prompt("check the screenshot");
      await h.settle();
      assert.match(answered, /looks good/, "the typed message reaches the model as the next prompt");
      assert.equal(h.userMessages().filter((m) => m === "looks good").length, 1, "sent once, not repeated by hand");
      assert.equal(h.faux.getPendingResponseCount(), 1);
    } finally {
      h.dispose();
    }
  });

  it("diverts mid-run typing to user-help when the run is thrashing", async () => {
    const h = await createHarness({ extensions: [antiLoopExt], files: { "a.js": "a" } });
    try {
      let jumpIn = "";
      h.faux.setResponses([
        call("read", { path: "a.js" }),
        call("read", { path: "a.js" }),
        call("read", { path: "a.js" }), // blocked → recovery 1: the run is thrashing
        () => {
          void h.session.prompt("it breaks on the settings tab", { streamingBehavior: "steer" });
          return call("read", { path: "b.js" });
        },
        (context) => {
          jumpIn = JSON.stringify((seenBy(context).last as { content?: unknown } | undefined)?.content ?? "");
          return reply("Which button did you click?");
        },
        reply("unused"),
      ]);
      await h.session.prompt("fix the bug");
      await h.settle();
      assert.match(jumpIn, /it breaks on the settings tab/);
      assert.match(jumpIn, /ANTI-LOOP user-help/, "the reply to the jump-in message is in user-help mode");
    } finally {
      h.dispose();
    }
  });
});

describe("anti-loop: shell commands get a time limit", () => {
  it("a command with no timeout is stopped at the default, and the model is told what to do instead", async () => {
    const h = await createHarness({ extensions: [antiLoopExt] });
    try {
      writeProjectConfig(h.cwd, "anti-loop.config.json", { shellTimeoutSec: 1 });
      let result = "";
      h.faux.setResponses([
        call("bash", { command: `node -e "setTimeout(() => {}, 8000)"` }),
        (c) => {
          const last = seenBy(c).last as { content?: Array<{ type: string; text?: string }> };
          result = (last.content ?? []).map((b) => b.text ?? "").join("\n");
          return reply("ok");
        },
        reply("unused"),
      ]);
      const started = Date.now();
      await h.session.prompt("wait for it");
      await h.settle();
      assert.ok(Date.now() - started < 7000, "stopped long before the command would end");
      assert.match(result, /timed out after 1/i);
      assert.match(result, /default time limit \(1 s; Pi itself has none\).*timeout set in seconds.*narrow it to the project folder/s);
    } finally {
      h.dispose();
    }
  });

  it("a timeout the model gave is kept", async () => {
    const h = await createHarness({ extensions: [antiLoopExt] });
    try {
      writeProjectConfig(h.cwd, "anti-loop.config.json", { shellTimeoutSec: 1 });
      let result = "";
      h.faux.setResponses([
        call("bash", { command: `node -e "setTimeout(() => console.log('done'), 1500)"`, timeout: 20 }),
        (c) => {
          const last = seenBy(c).last as { content?: Array<{ type: string; text?: string }> };
          result = (last.content ?? []).map((b) => b.text ?? "").join("\n");
          return reply("ok");
        },
        reply("unused"),
      ]);
      await h.session.prompt("run it");
      await h.settle();
      assert.match(result, /done/);
      assert.doesNotMatch(result, /time limit/);
    } finally {
      h.dispose();
    }
  });
});
