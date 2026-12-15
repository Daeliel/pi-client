import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import showExt from "../extensions/show/index";
import { APP_ENTRY, type AppEvent } from "../extensions/shared/app-events";
import { setSimple } from "../extensions/shared/simple";
import { call, createHarness, reply, seenBy, type FauxResponseStep, type Harness } from "./harness";

function entries(h: Harness, type: string): unknown[] {
  return h.session.sessionManager
    .getEntries()
    .filter((e) => e.type === "custom" && (e as { customType?: string }).customType === type)
    .map((e) => (e as unknown as { data: unknown }).data);
}

function lastResult(context: unknown): string {
  const last = seenBy(context as never).last as { role?: string; content?: { type: string; text?: string }[] } | undefined;
  return last?.role === "toolResult" ? (last.content ?? []).map((b) => b.text ?? "").join("\n") : "";
}

function capture(into: string[], next: FauxResponseStep = reply("done")): FauxResponseStep {
  return ((c: unknown) => {
    into.push(lastResult(c));
    return next;
  }) as never;
}

// A 1×1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

describe("show and simple mode", () => {
  it("/simple adds the plain-words instructions and offers the show tools; off takes them away", async () => {
    const notes: string[] = [];
    const h = await createHarness({ extensions: [showExt], ui: { notify: ((m: string) => void notes.push(m)) as never } });
    try {
      let on = { tools: [] as string[], systemPrompt: "" };
      let off = { tools: [] as string[], systemPrompt: "" };
      await h.session.prompt("/simple on");
      h.faux.setResponses([(c) => ((on = seenBy(c)), reply("ok"))]);
      await h.session.prompt("make the button blue");
      await h.settle();
      assert.match(on.systemPrompt, /## Simple mode/);
      for (const t of ["show_user", "record_demo", "record_screen"]) assert.ok(on.tools.includes(t), t);
      const mode = (entries(h, APP_ENTRY) as AppEvent[]).filter((e) => e.kind === "mode").at(-1);
      assert.ok(mode?.kind === "mode" && mode.simple, "the app hears that simple mode is on");

      await h.session.prompt("/simple off");
      h.faux.setResponses([(c) => ((off = seenBy(c)), reply("ok"))]);
      await h.session.prompt("make the button red");
      await h.settle();
      assert.doesNotMatch(off.systemPrompt, /## Simple mode/);
      assert.ok(!off.tools.includes("show_user"), "not offered without simple mode or a request to show");
      assert.ok(notes.some((n) => /Simple mode on/.test(n)));
    } finally {
      setSimple(false);
      h.dispose();
    }
  });

  it("show_user keeps a copy, draws it in the chat, and tells the app — the picture is not sent back to the model", async () => {
    const h = await createHarness({ extensions: [showExt], files: { "shots/start.png": PNG.toString("latin1") } });
    fs.writeFileSync(path.join(h.cwd, "shots/start.png"), PNG);
    try {
      const seen: string[] = [];
      h.faux.setResponses([call("show_user", { caption: "The new start screen", files: ["shots/start.png", "nope.png"] }), capture(seen)]);
      await h.session.prompt("show me the start screen");
      await h.settle();
      assert.match(seen[0]!, /Shown to the person: The new start screen/);
      assert.match(seen[0]!, /Not shown: nope\.png: no such file/);
      const shown = entries(h, "pi-client.show") as { caption: string; items: { path: string; kind: string }[] }[];
      assert.equal(shown.length, 1);
      const kept = shown[0]!.items[0]!.path;
      assert.equal(path.dirname(kept), path.join(h.cwd, ".pi", "show"));
      assert.ok(fs.existsSync(kept));
      const app = (entries(h, APP_ENTRY) as AppEvent[]).find((e) => e.kind === "show");
      assert.ok(app?.kind === "show" && app.say === "The new start screen" && app.files[0]!.path === kept);
    } finally {
      h.dispose();
    }
  });

  it("record_screen: the whole screen needs the person's OK; a window that is not there is said plainly", async () => {
    const asked: string[] = [];
    const h = await createHarness({ extensions: [showExt], ui: { confirm: (async (t: string) => (asked.push(t), false)) as never } });
    try {
      const seen: string[] = [];
      h.faux.setResponses([
        call("record_screen", { action: "start", screen: true }),
        capture(seen, call("record_screen", { action: "start", window: "No Such Window 7f3a" })),
        capture(seen, call("record_screen", { action: "stop" })),
        capture(seen),
      ]);
      await h.session.prompt("record a demo of it");
      await h.settle();
      assert.equal(asked[0], "Record your whole screen?");
      assert.match(seen[0]!, /said no to recording the whole screen/);
      if (process.platform === "win32") assert.match(seen[1]!, /did not start|ffmpeg is needed/);
      assert.match(seen[2]!, /Nothing is being recorded/);
    } finally {
      h.dispose();
    }
  });
});
