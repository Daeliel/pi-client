import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import statusExt from "../extensions/status/index";
import guardExt, { ALLOW_ONCE, BLOCK } from "../extensions/guard/index";
import playtestExt, { GOOD, NOT_RIGHT } from "../extensions/playtest/index";
import notifyExt, { SETTLE_GRACE_MS, setSender } from "../extensions/notify/index";
import { APP_ENTRY, APP_SCHEMA, type AppEvent } from "../extensions/shared/app-events";
import { setPlaytestSession } from "../extensions/shared/playtest";
import { call, createHarness, reply, writeProjectConfig, type Harness } from "./harness";

type Sent = AppEvent & { v: number; at: number };

/** Every app event in the session, in order. */
function appEvents(h: Harness): Sent[] {
  return h.session.sessionManager
    .getEntries()
    .filter((e) => e.type === "custom" && (e as { customType?: string }).customType === APP_ENTRY)
    .map((e) => (e as unknown as { data: Sent }).data);
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The harness keeps projects in the temp folder, where the guard lets the model work freely: move "temp" elsewhere. */
function elsewhereTemp(): () => void {
  const keys = ["TEMP", "TMP", "TMPDIR"] as const;
  const old = keys.map((k) => process.env[k]);
  const dir = fs.mkdtempSync(path.join(process.cwd(), ".guard-tmp-"));
  for (const k of keys) process.env[k] = dir;
  return () => {
    keys.forEach((k, i) => {
      if (old[i] === undefined) delete process.env[k];
      else process.env[k] = old[i];
    });
    fs.rmSync(dir, { recursive: true, force: true });
  };
}

describe("app channel", () => {
  it("with an app attached, the status line goes out in parts; the modes go out once, and again when they change", async () => {
    const h = await createHarness({ extensions: [statusExt], ui: {}, mode: "rpc" });
    try {
      h.faux.setResponses([
        call("status", { step: "Building the time picker", percent: 40 }),
        call("write", { path: "a.txt", content: "x" }),
        reply("done"),
      ]);
      await h.session.prompt("build it");
      await h.settle();
      const events = appEvents(h);
      assert.ok(events.every((e) => e.v === APP_SCHEMA && typeof e.at === "number"));
      const modes = events.filter((e) => e.kind === "mode");
      assert.equal(modes.length, 1, "unchanged modes are not repeated");
      assert.deepEqual(
        { playtest: modes[0]!.playtest, strict: modes[0]!.strict, autopilot: modes[0]!.autopilot, say: modes[0]!.say },
        { playtest: false, strict: false, autopilot: false, say: "Normal mode." },
      );
      const activity = events.filter((e) => e.kind === "activity");
      assert.deepEqual(activity[0], { ...activity[0], phase: "thinking", say: "Thinking it through" });
      const stepped = activity.find((e) => e.step === "Building the time picker")!;
      assert.equal(stepped.say, "Building the time picker", "the model's step is the sentence");
      assert.equal(stepped.percent, 40);
      assert.equal(stepped.estimated, true);
      const changing = activity.find((e) => e.phase === "changing")!;
      assert.equal(changing.changed, 1);
      assert.match(changing.detail ?? "", /Building the time picker · editing \(1 file\) · ~40%/);
      assert.equal(activity.at(-1)!.phase, "idle", "cleared when the run is over");
      for (let i = 1; i < activity.length; i++) {
        assert.notDeepEqual({ ...activity[i], at: 0 }, { ...activity[i - 1], at: 0 }, "no identical repeats");
      }
    } finally {
      h.dispose();
    }
  });

  it("in the terminal, live activity is not saved (only the modes)", async () => {
    const h = await createHarness({ extensions: [statusExt], ui: {}, mode: "tui" });
    try {
      h.faux.setResponses([call("status", { step: "Working", percent: 10 }), reply("done")]);
      await h.session.prompt("go");
      await h.settle();
      const kinds = appEvents(h).map((e) => e.kind);
      assert.deepEqual(kinds, ["mode"]);
    } finally {
      h.dispose();
    }
  });

  it("guard: a plain permission card comes right before its dialog, and the decision follows as the project's edge", async () => {
    const titles: string[] = [];
    const answers = [ALLOW_ONCE, BLOCK];
    let eventsAtDialog: Sent[] = [];
    const h = await createHarness({
      extensions: [guardExt],
      mode: "rpc",
      ui: {
        select: (async (title: string) => {
          titles.push(title);
          eventsAtDialog = appEvents(h);
          return answers.shift();
        }) as never,
      },
    });
    try {
      const cmd = "node -e \"console.log('ran')\" # $FAKE_API_KEY";
      h.faux.setResponses([call("bash", { command: cmd }), call("bash", { command: cmd }), reply("ok")]);
      await h.session.prompt("show the key");
      await h.settle();
      assert.equal(titles.length, 2);
      const asks = appEvents(h).filter((e) => e.kind === "ask");
      assert.equal(asks.length, 2);
      const ask = asks[0]!;
      assert.equal(eventsAtDialog.at(-1)!.kind, "ask", "the card is sent before the dialog opens");
      if (ask.kind !== "ask") throw new Error("not an ask");
      assert.equal(ask.type, "permission");
      assert.equal(ask.dialogTitle, titles[0], "an app pairs the card with the dialog by its title");
      assert.equal(ask.say, "I'd like to look at something that can hold passwords or keys.");
      assert.equal(ask.why, "Passwords and keys should stay private.");
      assert.equal(ask.risk, "high");
      assert.doesNotMatch(ask.say, /FAKE_API_KEY|node/, "no commands in the plain sentence");
      assert.match(ask.detail ?? "", /\$FAKE_API_KEY/, "the technical side keeps it");
      assert.deepEqual(ask.options.map((o) => o.id), ["allow-once", "allow-session", "block"]);
      assert.equal(ask.options[2]!.label, "Don't allow");
      assert.equal(ask.options[2]!.value, BLOCK, "the value is what goes back to the dialog");
      assert.notEqual(asks[0]!.kind === "ask" && asks[0]!.askId, asks[1]!.kind === "ask" && asks[1]!.askId);
      const edges = appEvents(h).filter((e) => e.kind === "edge");
      assert.deepEqual(
        edges.map((e) => e.kind === "edge" && [e.decision, e.by, e.say]),
        [
          ["allowed", "you", "You let me look at something that can hold passwords or keys."],
          ["blocked", "you", "You stopped me: I won't look at something that can hold passwords or keys."],
        ],
      );
    } finally {
      h.dispose();
    }
  });

  it("guard: with nobody to ask, the block is sent as the edge, decided by a rule", async () => {
    const h = await createHarness({ extensions: [guardExt] });
    const restoreTemp = elsewhereTemp();
    const sentinel = path.join(path.dirname(h.cwd), "app-edge-sentinel");
    fs.mkdirSync(sentinel, { recursive: true });
    try {
      h.faux.setResponses([call("bash", { command: `rm -rf ${sentinel.split(path.sep).join("/")}` }), reply("ok")]);
      await h.session.prompt("clean up");
      await h.settle();
      const edges = appEvents(h).filter((e) => e.kind === "edge");
      assert.equal(edges.length, 1);
      const e = edges[0]!;
      if (e.kind !== "edge") throw new Error("not an edge");
      assert.equal(e.decision, "blocked");
      assert.equal(e.by, "rule");
      assert.equal(e.say, "Stopped: I can't delete files outside your project while nobody is here to approve it.");
      assert.ok(fs.existsSync(sentinel));
    } finally {
      restoreTemp();
      fs.rmSync(sentinel, { recursive: true, force: true });
      h.dispose();
    }
  });

  it("playtest: the handover goes out as a card with its parts, and Not right asks for a note the same way", async () => {
    const titles: string[] = [];
    const inputs: string[] = [];
    const answers = [NOT_RIGHT, GOOD];
    const h = await createHarness({
      extensions: [playtestExt],
      mode: "rpc",
      ui: {
        select: (async (title: string) => (titles.push(title), answers.shift())) as never,
        input: (async (title: string) => (inputs.push(title), "the button does nothing")) as never,
      },
    });
    try {
      await h.session.prompt("/playtest on");
      const handover = { did: ["The time follows your clock setting"], tryIt: ["Open Reminders", "Tap the time"], watchFor: ["Is the font too small?"] };
      h.faux.setResponses([
        call("write", { path: "a.app", content: "v1" }),
        call("hand_over", handover),
        reply("Handed over."),
        call("write", { path: "a.app", content: "v2" }),
        call("hand_over", handover),
        reply("Handed over again."),
        reply("unused"),
      ]);
      await h.session.prompt("build a.app");
      await h.settle();
      await h.settle();
      const asks = appEvents(h).filter((e) => e.kind === "ask");
      assert.deepEqual(asks.map((a) => a.kind === "ask" && a.type), ["handover", "tell", "handover"]);
      const first = asks[0]!;
      if (first.kind !== "ask") throw new Error("not an ask");
      assert.deepEqual(first.handover, handover);
      assert.equal(first.dialogTitle, titles[0]);
      assert.deepEqual(first.options.map((o) => [o.id, o.value]), [["good", GOOD], ["not-right", NOT_RIGHT]]);
      const tell = asks[1]!;
      if (tell.kind !== "ask") throw new Error("not an ask");
      assert.equal(tell.dialogTitle, inputs[0]);
      assert.match(tell.placeholder ?? "", /the button does nothing/);
    } finally {
      setPlaytestSession(false);
      h.dispose();
    }
  });

  it("notify: with an app attached, Pi sends no desktop notifications of its own", async () => {
    const sent: string[] = [];
    setSender((_title, body) => void sent.push(body));
    const h = await createHarness({ extensions: [notifyExt], ui: {}, mode: "rpc" });
    try {
      writeProjectConfig(h.cwd, "notify.config.json", { minSeconds: 0 });
      h.faux.setResponses([reply("Renamed the save button.")]);
      await h.session.prompt("rename the save button");
      await h.settle();
      await wait(SETTLE_GRACE_MS + 200);
      assert.deepEqual(sent, []);
    } finally {
      setSender(null);
      h.dispose();
    }
  });
});
