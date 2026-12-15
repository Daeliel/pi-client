import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import autopilotExt from "../extensions/autopilot/index";
import planExt from "../extensions/plan/index";
import polishExt from "../extensions/polish/index";
import { addSource } from "../extensions/plan/sources";
import playtestExt from "../extensions/playtest/index";
import { checksOff, draftRunOn, playtestOn, setPlaytestSession } from "../extensions/shared/playtest";
import { setStrict } from "../extensions/shared/guard-strict";
import { APP_VERIFY_CONFIG, call, createHarness, reply, seenBy, writeProjectConfig } from "./harness";

const BLUEPRINT = ".pi/blueprint/BLUEPRINT.md";
const POINTS_FILE = ".pi/blueprint/POINTS.md";

/** The user's request, word for word — the plan's source. */
const REQUEST = "Make a.app say fixed, and make b.app record the second step.";
const POINTS = `- S-01 (SRC-1) "Make a.app say fixed"
- S-02 (SRC-1) "make b.app record the second step"
`;

/** Register the request as SRC-1 and its points, as a model following the procedure would. */
function seedSources(cwd: string) {
  addSource(cwd, BLUEPRINT, { text: REQUEST });
  fs.writeFileSync(path.join(cwd, POINTS_FILE), POINTS);
}

const BP = `# Blueprint: app

Goal: make a.app say fixed and b.app record the second step.
Bar: spec

## v1
- [ ] **R-01** a.app contains the word fixed when opened · serves: S-01 · proves: verify
- [ ] **R-02** b.app records that the second step is done · serves: S-02 · proves: verify
`;

/** UI that approves: Start, no time limit; confirms everything (git init, rollback). */
function approvingUi(log: string[] = []) {
  return {
    select: (async (title: string, options: string[]) => {
      log.push(title.split("\n")[0]!);
      if (title.startsWith("Autopilot")) return "Start";
      if (title === "Time budget") return "No time limit";
      return options[0];
    }) as never,
    confirm: (async (title: string) => {
      log.push(title);
      return true;
    }) as never,
  };
}

const startsWith = (msgs: string[], prefix: string) => msgs.filter((m) => m.startsWith(prefix)).length;

function readBp(cwd: string): string {
  return fs.readFileSync(path.join(cwd, BLUEPRINT), "utf8");
}

describe("autopilot", () => {
  it("writes a blueprint, asks once, builds item by item from evidence, and ignores ticked boxes", async () => {
    const dialogs: string[] = [];
    const h = await createHarness({ extensions: [planExt, autopilotExt], ui: approvingUi(dialogs) });
    try {
      writeProjectConfig(h.cwd, "verify.config.json", APP_VERIFY_CONFIG);
      writeProjectConfig(h.cwd, "autopilot.config.json", { checkpoints: false });
      const tampered = BP.replace("- [ ] **R-01**", "- [~] **R-01**").replace("- [ ] **R-02**", "- [x] **R-02**");
      h.faux.setResponses([
        call("start_autopilot", { goal: "app" }), // no blueprint yet -> procedure
        call("add_source", { text: REQUEST }),
        call("write", { path: POINTS_FILE, content: POINTS }),
        call("write", { path: BLUEPRINT, content: BP }),
        call("blueprint_check", {}),
        call("start_autopilot", { goal: "app" }), // approved -> brief for R-01
        call("write", { path: "a.app", content: "fixed" }),
        call("write", { path: BLUEPRINT, content: tampered }), // tries to tick R-02 itself
        reply("R-01 done"),
        call("write", { path: "b.app", content: "done" }),
        reply("R-02 done"),
        reply("unused"),
      ]);
      await h.session.prompt("build the app to spec and come back when it's all done");
      await h.settle();

      const users = h.userMessages();
      assert.equal(dialogs.filter((d) => d.startsWith("Autopilot")).length, 1, "one approval dialog");
      assert.equal(startsWith(users, "AUTOPILOT — next item R-02"), 1, "R-02 was built after all — the ticked box was reverted");
      const bp = readBp(h.cwd);
      assert.match(bp, /- \[x\] \*\*R-01\*\*/);
      assert.match(bp, /- \[x\] \*\*R-02\*\*/);
      const run = JSON.parse(fs.readFileSync(path.join(h.cwd, ".pi/blueprint/run.json"), "utf8"));
      assert.equal(run.status, "done");
      assert.equal(run.finished, 2);
      assert.equal(h.faux.getPendingResponseCount(), 1, "quiet once the scope is done");
    } finally {
      h.dispose();
    }
  });

  it("after a restart the run is paused: the model is told so, and 'resume autopilot' continues it once the user confirms", async () => {
    const asked: string[] = [];
    const run = {
      status: "running", goal: "app", scope: "all", budgetMinutes: null, usedMs: 0, checkpoints: null, commits: [], attempts: {},
      marks: {}, manualBuilt: [], current: "R-01", stalls: 0, finished: 0, replanAt: -1, startedAt: new Date().toISOString(),
    };
    const h = await createHarness({
      extensions: [planExt, autopilotExt],
      files: { [BLUEPRINT]: BP, [POINTS_FILE]: POINTS, ".pi/blueprint/run.json": JSON.stringify(run) },
      ui: {
        select: (async (title: string, options: string[]) => (asked.push(title), options[0])) as never,
        confirm: (async (title: string) => (asked.push(title), true)) as never,
      },
    });
    try {
      writeProjectConfig(h.cwd, "verify.config.json", APP_VERIFY_CONFIG);
      writeProjectConfig(h.cwd, "autopilot.config.json", { checkpoints: false });
      let first = { tools: [] as string[], systemPrompt: "" };
      let startReply = "";
      h.faux.setResponses([
        (c) => ((first = seenBy(c)), call("start_autopilot", { goal: "app" })),
        (c) => {
          const last = seenBy(c).last as { content?: { text?: string }[] };
          startReply = (last.content ?? []).map((b) => b.text ?? "").join("");
          return call("resume_autopilot", {});
        },
        call("write", { path: "a.app", content: "fixed" }),
        reply("R-01 done"),
        call("write", { path: "b.app", content: "done" }),
        reply("R-02 done"),
        reply("unused"),
      ]);
      await h.session.prompt("resume autopilot");
      await h.settle();
      assert.match(first.systemPrompt, /AUTOPILOT is PAUSED \(session restarted\), at item R-01/);
      assert.ok(first.tools.includes("resume_autopilot"));
      assert.match(startReply, /call resume_autopilot/, "start_autopilot does not start over a paused run");
      assert.ok(asked.some((t) => t.startsWith("Resume autopilot?")), "the user confirms");
      const bp = readBp(h.cwd);
      assert.match(bp, /- \[x\] \*\*R-01\*\*/);
      assert.match(bp, /- \[x\] \*\*R-02\*\*/);
      const saved = JSON.parse(fs.readFileSync(path.join(h.cwd, ".pi/blueprint/run.json"), "utf8"));
      assert.equal(saved.status, "done");
    } finally {
      h.dispose();
    }
  });

  it("a second identical autopilot message is dropped, so the model does not redo a finished item", async () => {
    const h = await createHarness({ extensions: [planExt, autopilotExt] });
    try {
      const brief = "AUTOPILOT — next item R-02 · v1 1/2 done · 3 min used\n\nR-02: b.app records the second step";
      h.faux.setResponses([reply("on it"), reply("again?"), reply("unused")]);
      await h.session.sendUserMessage(brief);
      await h.settle();
      await h.session.sendUserMessage(brief);
      await h.settle();
      await h.session.sendUserMessage(brief.replace("3 min", "4 min"));
      await h.settle();
      assert.deepEqual(h.userMessages().map((m) => m.slice(0, 50)), [brief.slice(0, 50), brief.replace("3 min", "4 min").slice(0, 50)]);
      const notes = h.session.sessionManager.getEntries().filter((e) => (e as { customType?: string }).customType === "pi-client-autopilot-sent");
      assert.equal(notes.filter((e) => (e as unknown as { data: { dropped?: boolean } }).data.dropped).length, 1, "the dropped copy is noted");
    } finally {
      h.dispose();
    }
  });

  it("with strict guard mode on, the user confirms it pauses for the run; saying no does not start it", async () => {
    for (const confirmPause of [false, true]) {
      const asked: string[] = [];
      const h = await createHarness({
        extensions: [planExt, autopilotExt],
        files: { [BLUEPRINT]: BP },
        ui: {
          ...approvingUi(),
          confirm: (async (title: string, message: string) => {
            asked.push(`${title}: ${message}`);
            return title.startsWith("Strict mode") ? confirmPause : false;
          }) as never,
        },
      });
      try {
        seedSources(h.cwd);
        writeProjectConfig(h.cwd, "verify.config.json", APP_VERIFY_CONFIG);
        writeProjectConfig(h.cwd, "autopilot.config.json", { checkpoints: false });
        setStrict(true);
        h.faux.setResponses([call("write", { path: "a.app", content: "fixed" }), reply("R-01 done"), call("write", { path: "b.app", content: "done" }), reply("R-02 done"), reply("unused")]);
        await h.session.prompt("/autopilot");
        await h.settle();
        const pauses = asked.filter((q) => q.startsWith("Strict mode pauses during autopilot"));
        assert.equal(pauses.length, 1, asked.join(" | "));
        assert.match(pauses[0]!, /every command the model runs is written to the guard log/);
        const ran = fs.existsSync(path.join(h.cwd, ".pi/blueprint/run.json"));
        assert.equal(ran, confirmPause, confirmPause ? "confirmed: the run starts" : "declined: no run");
      } finally {
        setStrict(false);
        h.dispose();
      }
    }
  });

  it("starting a run turns playtest mode off: the brief sees the checks, not hand_over, and the change is saved", async () => {
    const notes: string[] = [];
    const h = await createHarness({
      extensions: [planExt, autopilotExt, playtestExt],
      files: { [BLUEPRINT]: BP },
      ui: { ...approvingUi(), notify: ((m: string) => void notes.push(m)) as never },
    });
    try {
      seedSources(h.cwd);
      writeProjectConfig(h.cwd, "verify.config.json", APP_VERIFY_CONFIG);
      writeProjectConfig(h.cwd, "autopilot.config.json", { checkpoints: false });
      await h.session.prompt("/playtest on");
      assert.ok(playtestOn());
      let seen = { tools: [] as string[], systemPrompt: "" };
      h.faux.setResponses([
        (context) => {
          seen = seenBy(context);
          return call("write", { path: "a.app", content: "fixed" });
        },
        reply("R-01 done"),
        call("write", { path: "b.app", content: "done" }),
        reply("R-02 done"),
        reply("unused"),
      ]);
      await h.session.prompt("/autopilot");
      await h.settle();
      assert.ok(!playtestOn());
      assert.ok(notes.some((n) => /Playtest mode off — autopilot works with the checks/.test(n)));
      assert.ok(seen.tools.includes("finish_autopilot"), "autopilot's own tools are back");
      assert.ok(!seen.tools.includes("hand_over"));
      assert.doesNotMatch(seen.systemPrompt, /## Playtest mode/);
      const saved = h.session.sessionManager
        .getBranch()
        .filter((e) => e.type === "custom" && e.customType === "pi-client-playtest")
        .map((e) => (e as { data?: { session?: boolean } }).data?.session);
      assert.equal(saved.at(-1), false, "a restart does not bring playtest back");
      const run = JSON.parse(fs.readFileSync(path.join(h.cwd, ".pi/blueprint/run.json"), "utf8"));
      assert.equal(run.finished, 2);
    } finally {
      setPlaytestSession(false);
      h.dispose();
    }
  });

  it("a new run proves an item left in progress first: built work is recorded, not briefed again", async () => {
    const notes: string[] = [];
    const started = BP.replace("- [ ] **R-01**", "- [~] **R-01**"); // an earlier run built it, never proved it
    const h = await createHarness({
      extensions: [planExt, autopilotExt],
      files: { [BLUEPRINT]: started, "a.app": "fixed" },
      ui: { ...approvingUi(), notify: ((m: string) => void notes.push(m)) as never },
    });
    try {
      seedSources(h.cwd);
      writeProjectConfig(h.cwd, "verify.config.json", APP_VERIFY_CONFIG);
      writeProjectConfig(h.cwd, "autopilot.config.json", { checkpoints: false });
      h.faux.setResponses([
        call("start_autopilot", { goal: "app" }),
        call("write", { path: "b.app", content: "done" }),
        reply("R-02 done"),
        reply("unused"),
      ]);
      await h.session.prompt("carry on building it");
      await h.settle();
      const all = JSON.stringify(h.session.messages);
      assert.doesNotMatch(all, /next item R-01/, "R-01 is not briefed again");
      assert.match(all, /next item R-02/);
      assert.ok(notes.some((n) => /R-01 already built — evidence passes, marked done/.test(n)));
      assert.match(readBp(h.cwd), /- \[x\] \*\*R-01\*\*/);
      const run = JSON.parse(fs.readFileSync(path.join(h.cwd, ".pi/blueprint/run.json"), "utf8"));
      assert.equal(run.finished, 2);
    } finally {
      h.dispose();
    }
  });

  it("an item left in progress that does not pass yet is briefed as started: look at what exists first", async () => {
    const started = BP.replace("- [ ] **R-01**", "- [~] **R-01**");
    const h = await createHarness({ extensions: [planExt, autopilotExt], files: { [BLUEPRINT]: started, "a.app": "half" }, ui: approvingUi() });
    try {
      seedSources(h.cwd);
      writeProjectConfig(h.cwd, "verify.config.json", APP_VERIFY_CONFIG);
      writeProjectConfig(h.cwd, "autopilot.config.json", { checkpoints: false });
      h.faux.setResponses([call("start_autopilot", { goal: "app" }), reply("pausing here"), reply("unused"), reply("unused")]);
      await h.session.prompt("carry on building it");
      assert.match(JSON.stringify(h.session.messages), /next item R-01[\s\S]*R-01 was already started earlier and its evidence does not pass yet/);
    } finally {
      h.dispose();
    }
  });

  it("retries a failing item, blocks it at the attempt cap, and moves on", async () => {
    const h = await createHarness({ extensions: [planExt, autopilotExt], files: { [BLUEPRINT]: BP }, ui: approvingUi() });
    try {
      seedSources(h.cwd);
      writeProjectConfig(h.cwd, "verify.config.json", APP_VERIFY_CONFIG);
      writeProjectConfig(h.cwd, "autopilot.config.json", { checkpoints: false, itemAttempts: 2 });
      h.faux.setResponses([
        call("start_autopilot", { goal: "app" }),
        call("write", { path: "a.app", content: "broken" }),
        reply("done"),
        call("write", { path: "a.app", content: "still broken" }),
        reply("done"),
        // R-01 blocked; R-02 is next — and its proof (same suite) fails too, but it gets its own attempts
        call("write", { path: "b.app", content: "done" }),
        reply("done"),
        call("write", { path: "b.app", content: "done again" }),
        reply("done"),
        reply("unused"),
      ]);
      await h.session.prompt("build it all, don't stop");
      await h.settle();

      const users = h.userMessages();
      assert.equal(startsWith(users, "AUTOPILOT — R-01 is not proven yet (attempt 2/2)"), 1);
      assert.equal(startsWith(users, "AUTOPILOT — next item R-02"), 1, "moved on after blocking R-01");
      const bp = readBp(h.cwd);
      assert.match(bp, /- \[!\] \*\*R-01\*\*.*· blocked: /);
      assert.match(bp, /- \[!\] \*\*R-02\*\*/);
      assert.equal(h.faux.getPendingResponseCount(), 1);
    } finally {
      h.dispose();
    }
  });

  it("'Don't offer again this session' hides the tool; a stop without edits is nudged, then the item is blocked and the run moves on", async () => {
    const h = await createHarness({
      extensions: [planExt, autopilotExt],
      files: { [BLUEPRINT]: BP },
      ui: {
        select: (async (title: string) => (title.startsWith("Autopilot") ? "Don't offer again this session" : undefined)) as never,
      },
    });
    try {
      seedSources(h.cwd);
      let toolsAfter: string[] = [];
      h.faux.setResponses([
        call("start_autopilot", { goal: "app" }),
        reply("ok, normal mode"),
        (context) => {
          toolsAfter = seenBy(context).tools;
          return reply("next");
        },
      ]);
      await h.session.prompt("just build everything");
      await h.session.prompt("now something else");
      assert.ok(!toolsAfter.includes("start_autopilot"), toolsAfter.join(", "));
    } finally {
      h.dispose();
    }

    const h2 = await createHarness({ extensions: [planExt, autopilotExt], files: { [BLUEPRINT]: BP }, ui: approvingUi() });
    try {
      seedSources(h2.cwd);
      writeProjectConfig(h2.cwd, "verify.config.json", APP_VERIFY_CONFIG);
      writeProjectConfig(h2.cwd, "autopilot.config.json", { checkpoints: false, stallStops: 2 });
      h2.faux.setResponses([
        call("start_autopilot", { goal: "app" }),
        reply("Which colour should the app use?"), // a question, no edits
        reply("Still thinking."), // second stop without edits -> R-01 blocked, run moves on
        reply("Hmm."),
        reply("Not sure."), // R-02 blocked too
        reply("unused"),
      ]);
      await h2.session.prompt("build all of it");
      await h2.settle();
      const users = h2.userMessages();
      assert.equal(startsWith(users, "AUTOPILOT — you stopped without changing anything (1/2). Continue with R-01"), 1);
      assert.equal(startsWith(users, "AUTOPILOT — you stopped without changing anything (1/2). Continue with R-02"), 1);
      const nudge = users.find((m) => m.startsWith("AUTOPILOT — you stopped"))!;
      assert.match(nudge, /choose what you would recommend/);
      assert.match(nudge, /evidence does not pass yet/);
      const bp = readBp(h2.cwd);
      assert.match(bp, /- \[!\] \*\*R-01\*\*.*· blocked: no progress after 2 stops/);
      assert.match(bp, /- \[!\] \*\*R-02\*\*.*· blocked: no progress after 2 stops/);
      const run = JSON.parse(fs.readFileSync(path.join(h2.cwd, ".pi/blueprint/run.json"), "utf8"));
      assert.equal(run.status, "done");
      assert.equal(h2.faux.getPendingResponseCount(), 1);
    } finally {
      h2.dispose();
    }
  });

  it("three items in a row with no progress pause the run: that is the model, not the items", async () => {
    const bp3 = `${BP}- [ ] **R-03** b.app also records the third step · serves: S-02 · proves: verify\n`;
    const h = await createHarness({ extensions: [planExt, autopilotExt], files: { [BLUEPRINT]: bp3 }, ui: approvingUi() });
    try {
      seedSources(h.cwd);
      writeProjectConfig(h.cwd, "verify.config.json", APP_VERIFY_CONFIG);
      writeProjectConfig(h.cwd, "autopilot.config.json", { checkpoints: false, stallStops: 1 });
      h.faux.setResponses([call("start_autopilot", { goal: "app" }), reply("…"), reply("…"), reply("…"), reply("unused")]);
      await h.session.prompt("build all of it");
      await h.settle();
      const run = JSON.parse(fs.readFileSync(path.join(h.cwd, ".pi/blueprint/run.json"), "utf8"));
      assert.equal(run.status, "paused");
      assert.match(run.stopReason, /no progress on 3 items in a row \(last: R-03\)/);
      assert.equal(h.faux.getPendingResponseCount(), 1);
    } finally {
      h.dispose();
    }
  });

  it("work done through bash counts once its evidence passes", async () => {
    const h = await createHarness({ extensions: [planExt, autopilotExt], files: { [BLUEPRINT]: BP }, ui: approvingUi() });
    try {
      seedSources(h.cwd);
      writeProjectConfig(h.cwd, "verify.config.json", APP_VERIFY_CONFIG);
      writeProjectConfig(h.cwd, "autopilot.config.json", { checkpoints: false });
      h.faux.setResponses([
        call("start_autopilot", { goal: "app" }),
        call("bash", { command: `node -e "require('fs').writeFileSync('a.app','fixed')"` }),
        reply("R-01 done"), // no edit tool ran, but the evidence passes
        reply("R-02 already passes"), // nothing to change: proven as it stands
        reply("unused"),
      ]);
      await h.session.prompt("build it all");
      await h.settle();
      const users = h.userMessages();
      assert.equal(startsWith(users, "AUTOPILOT — you stopped"), 0, users.join("\n---\n"));
      const bp = readBp(h.cwd);
      assert.match(bp, /- \[x\] \*\*R-01\*\*/);
      assert.match(bp, /- \[x\] \*\*R-02\*\*/);
      const run = JSON.parse(fs.readFileSync(path.join(h.cwd, ".pi/blueprint/run.json"), "utf8"));
      assert.equal(run.status, "done");
    } finally {
      h.dispose();
    }
  });

  it("an early 'done' is checked, deferring takes an item out of the run", async () => {
    const h = await createHarness({ extensions: [planExt, autopilotExt], files: { [BLUEPRINT]: BP }, ui: approvingUi() });
    try {
      seedSources(h.cwd);
      writeProjectConfig(h.cwd, "verify.config.json", APP_VERIFY_CONFIG);
      writeProjectConfig(h.cwd, "autopilot.config.json", { checkpoints: false });
      h.faux.setResponses([
        call("start_autopilot", { goal: "app" }),
        call("write", { path: "a.app", content: "fixed" }),
        call("finish_autopilot", {}), // R-02 still open
        call("defer_items", { ids: ["R-02"], reason: "needs a design decision" }),
        call("finish_autopilot", {}),
        reply("done"),
        reply("unused"),
      ]);
      await h.session.prompt("build it all");
      await h.settle();

      const transcript = JSON.stringify(h.session.messages);
      assert.match(transcript, /Not done yet\. Open in this run:\\n {2}\[ \] R-02/);
      const bp = readBp(h.cwd);
      assert.match(bp, /- \[x\] \*\*R-01\*\*/);
      assert.match(bp, /- \[-\] \*\*R-02\*\*.*· deferred: needs a design decision/);
      const run = JSON.parse(fs.readFileSync(path.join(h.cwd, ".pi/blueprint/run.json"), "utf8"));
      assert.equal(run.status, "done");
      assert.equal(h.faux.getPendingResponseCount(), 1);
    } finally {
      h.dispose();
    }
  });

  it("/blueprint writes a plan only; headless pi gets no autopilot unless config allows it", async () => {
    const h = await createHarness({ extensions: [planExt, autopilotExt], ui: {} });
    try {
      h.faux.setResponses([reply("blueprint written")]);
      await h.session.prompt("/blueprint a todo app with tags");
      await h.settle();
      const ask = h.userMessages().find((m) => m.startsWith("a todo app with tags"));
      assert.match(ask ?? "", /BLUEPRINT — write the plan to \.pi\/blueprint\/BLUEPRINT\.md/);
      assert.match(ask ?? "", /show the user the Reading and the Walkthrough/);
    } finally {
      h.dispose();
    }

    for (const headless of ["deny", "allow"] as const) {
      const hh = await createHarness({ extensions: [planExt, autopilotExt] }); // no UI = print mode
      try {
        writeProjectConfig(hh.cwd, "autopilot.config.json", { headless });
        let tools: string[] = [];
        hh.faux.setResponses([
          (context) => {
            tools = seenBy(context).tools;
            return reply("ok");
          },
        ]);
        await hh.session.prompt("build everything");
        assert.equal(tools.includes("start_autopilot"), headless === "allow", `${headless}: ${tools.join(", ")}`);
      } finally {
        hh.dispose();
      }
    }
  });

  it("product bar: one playtest before finishing; what it finds becomes items and gets built", async () => {
    const PRODUCT = BP.replace("Bar: spec", "Bar: product").replace(
      "\n## v1\n",
      `
## Reading
### Interpretations
### Additions

## Walkthrough
### M-01 Open the apps
- Situation: two files, a.app and b.app
- Decision: none — the person checks both say what they should
- Needs to see: the contents of both files
- Does: opens them
- Feedback: the words are there
- Then: done
- Turns off: nothing
### Forgotten moments
- First launch / orientation: M-01
- Learning the controls: n/a — no controls
- Waiting / idle: n/a
- Failure and its feedback: n/a
- Cancel / undo: n/a
- End of the loop and starting again: n/a
- Switching modes or stages: n/a — one screen
- Saving and coming back: n/a

## v1
`,
    ).replace("· serves: S-01 · proves: verify", "· serves: S-01 · moment: M-01 · proves: verify");
    const h = await createHarness({ extensions: [planExt, autopilotExt], files: { [BLUEPRINT]: PRODUCT }, ui: approvingUi() });
    try {
      seedSources(h.cwd);
      writeProjectConfig(h.cwd, "verify.config.json", APP_VERIFY_CONFIG);
      writeProjectConfig(h.cwd, "autopilot.config.json", { checkpoints: false });
      const withFinding = PRODUCT.replace("- [ ] **R-01**", "- [x] **R-01**").replace("- [ ] **R-02**", "- [x] **R-02**") +
        "- [ ] **R-03** c.app explains what the second step did, so a person understands it · serves: added · proves: verify\n";
      h.faux.setResponses([
        call("start_autopilot", { goal: "app" }),
        call("write", { path: "a.app", content: "fixed" }),
        reply("R-01 done"),
        // R-01 completes moment M-01: it is checked as a whole before the run moves on
        call("moment_check", { moment: "M-01", narration: "a.app opens and says fixed", differences: [] }),
        reply("M-01 checked"),
        call("write", { path: "b.app", content: "done" }),
        reply("R-02 done"),
        // playtest turn: the model finds a gap and adds it as an item
        call("write", { path: BLUEPRINT, content: withFinding }),
        reply("playtest: added R-03"),
        call("write", { path: "c.app", content: "explained" }),
        reply("R-03 done"),
        reply("unused"),
      ]);
      await h.session.prompt("build it to spec and come back when it's done");
      await h.settle();

      const users = h.userMessages();
      assert.equal(startsWith(users, "MOMENT CHECK M-01 Open the apps"), 1, "the completed moment was checked once");
      const checks = JSON.parse(fs.readFileSync(path.join(h.cwd, ".pi/blueprint/checks.json"), "utf8"));
      assert.equal(checks["M-01"].state, "done");
      assert.equal(startsWith(users, "AUTOPILOT — playtest before finishing (result bar: product)"), 1, "exactly one playtest");
      assert.equal(startsWith(users, "AUTOPILOT — next item R-03"), 1, "the finding was built");
      assert.match(readBp(h.cwd), /- \[x\] \*\*R-03\*\*/);
      const run = JSON.parse(fs.readFileSync(path.join(h.cwd, ".pi/blueprint/run.json"), "utf8"));
      assert.equal(run.status, "done");
      assert.equal(run.playtested, true);
      assert.equal(h.faux.getPendingResponseCount(), 1);
      const saved = JSON.parse(fs.readFileSync(path.join(h.cwd, ".pi/scenarios.config.json"), "utf8"));
      assert.equal(saved.bar, "product", "the blueprint's bar became the project's");
    } finally {
      h.dispose();
    }
  });

  it("checkpoints: offers git init, commits per item on its own branch, rolls back from an item", async () => {
    const env = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    const dialogs: string[] = [];
    const h = await createHarness({ extensions: [planExt, autopilotExt], files: { [BLUEPRINT]: BP }, ui: approvingUi(dialogs) });
    try {
      seedSources(h.cwd);
      writeProjectConfig(h.cwd, "verify.config.json", APP_VERIFY_CONFIG);
      h.faux.setResponses([
        call("start_autopilot", { goal: "app" }),
        call("write", { path: "a.app", content: "fixed" }),
        reply("R-01 done"),
        call("write", { path: "b.app", content: "done" }),
        reply("R-02 done"),
        reply("unused"),
      ]);
      await h.session.prompt("build it to spec, come back when done");
      await h.settle();

      const gitOut = (...args: string[]) => execFileSync("git", args, { cwd: h.cwd, encoding: "utf8" }).trim();
      assert.ok(dialogs.includes("Autopilot checkpoints"), "asked to git init");
      assert.equal(gitOut("rev-parse", "--abbrev-ref", "HEAD"), "autopilot/make-a-app-say-fixed-and-b-app-record");
      const log = gitOut("log", "--format=%s");
      assert.match(log, /^autopilot R-02: .*\nautopilot R-01: /);

      await h.session.prompt("/autopilot rollback R-02");
      assert.ok(dialogs.includes("Autopilot rollback"));
      assert.match(gitOut("log", "-1", "--format=%s"), /^autopilot R-01: /);
      assert.ok(!fs.existsSync(path.join(h.cwd, "b.app")), "R-02's work is undone");
      const bp = readBp(h.cwd);
      assert.match(bp, /- \[x\] \*\*R-01\*\*/);
      assert.match(bp, /- \[ \] \*\*R-02\*\*/);
    } finally {
      h.dispose();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("autopilot effort", () => {
  const MOMENT_BP = (cases = "") => `# Blueprint: app

Goal: make a.app say fixed and b.app record the second step.
Bar: spec

## Walkthrough
### M-01 Check the files
- Situation: two files
- Decision: none
- Needs to see: both files
- Does: opens them
- Feedback: the words are there
- Then: done
- Turns off: nothing

## v1
- [ ] **R-01** a.app contains the word fixed when opened · serves: S-01 · moment: M-01 · input: open a.app${cases} · proves: verify
- [ ] **R-02** b.app records that the second step is done · serves: S-02 · moment: M-01 · proves: verify
`;

  function lastText(c: unknown): string {
    const last = seenBy(c as never).last as { content?: { text?: string }[] | string } | undefined;
    const content = last?.content;
    return typeof content === "string" ? content : (content ?? []).map((b) => b.text ?? "").join("\n");
  }

  it("Standard: when a moment is built it is checked as a real user would, the seen gap is fixed, and its items are proven again", async () => {
    const notes: string[] = [];
    const h = await createHarness({ extensions: [planExt, autopilotExt], ui: { ...approvingUi(), notify: ((m: string) => void notes.push(m)) as never } });
    try {
      writeProjectConfig(h.cwd, "verify.config.json", APP_VERIFY_CONFIG);
      writeProjectConfig(h.cwd, "autopilot.config.json", { checkpoints: false });
      fs.mkdirSync(path.join(h.cwd, ".pi/blueprint"), { recursive: true });
      fs.writeFileSync(path.join(h.cwd, BLUEPRINT), MOMENT_BP());
      seedSources(h.cwd);
      let momentPrompt = "";
      let worksReply = "";
      let tools: string[] = [];
      h.faux.setResponses([
        call("start_autopilot", { goal: "app" }),
        call("write", { path: "a.app", content: "fixed" }),
        reply("R-01 built"),
        call("write", { path: "b.app", content: "done" }),
        reply("R-02 built"),
        (c) => {
          momentPrompt = lastText(c);
          tools = seenBy(c).tools;
          return call("moment_check", { moment: "M-01", narration: "a.app says fixed, b.app says done", differences: [] });
        },
        call("works_report", {
          moment: "M-01",
          gaps: [
            { tried: "open b.app", happened: "it does not say the step was saved", should: "say saved", seen: true },
            { tried: "open c.app", happened: "probably missing", should: "exist", seen: false },
          ],
        }),
        (c) => ((worksReply = lastText(c)), call("write", { path: "b.app", content: "done, saved" })),
        reply("fixed it"),
        reply("unused"),
      ]);
      await h.session.prompt("build the app to spec");
      await h.settle();

      assert.match(momentPrompt, /MOMENT CHECK M-01/);
      assert.match(momentPrompt, /HOW IT WORKS \(check 1\/1\).*works_report/s);
      assert.ok(tools.includes("works_report"), "works_report is offered during the check");
      assert.match(worksReply, /Fix these now.*open b\.app/s);
      assert.match(worksReply, /Not seen in the running app.*open c\.app/s);
      const run = JSON.parse(fs.readFileSync(path.join(h.cwd, ".pi/blueprint/run.json"), "utf8"));
      assert.equal(run.status, "done");
      assert.deepEqual(run.effort, { looks: "standard", works: "standard" });
      assert.equal(run.stage, null);
      assert.equal(run.works["M-01"].gaps.length, 2);
      assert.ok(notes.some((n) => /Effort: Standard/.test(n) && /How it works: 2 gap\(s\) found/.test(n)), notes.join("\n---\n"));
      assert.equal(h.faux.getPendingResponseCount(), 1);
    } finally {
      h.dispose();
    }
  });

  it("how it looks: when a moment closes, autopilot asks polish for a pass on the changed screen, then finishes", async () => {
    const notes: string[] = [];
    const h = await createHarness({ extensions: [planExt, polishExt, autopilotExt], ui: { ...approvingUi(), notify: ((m: string) => void notes.push(m)) as never } });
    try {
      writeProjectConfig(h.cwd, "verify.config.json", APP_VERIFY_CONFIG);
      writeProjectConfig(h.cwd, "autopilot.config.json", { checkpoints: false, worksChecks: { standard: 0 } });
      fs.mkdirSync(path.join(h.cwd, ".pi/blueprint"), { recursive: true });
      fs.writeFileSync(path.join(h.cwd, BLUEPRINT), MOMENT_BP());
      seedSources(h.cwd);
      let looksPrompt = "";
      h.faux.setResponses([
        call("start_autopilot", { goal: "app" }),
        call("write", { path: "a.app", content: "fixed" }),
        call("write", { path: "index.html", content: "<h1>fixed</h1>" }),
        reply("R-01 built"),
        call("write", { path: "b.app", content: "done" }),
        reply("R-02 built"),
        call("moment_check", { moment: "M-01", narration: "both files say it", differences: [] }),
        reply("checked"),
        (c) => ((looksPrompt = lastText(c)), call("polish_report", { surface: "App", weaknesses: ["heading — plain default font — a clear title style"] })),
        call("write", { path: "index.html", content: "<h1 class=title>fixed</h1>" }),
        reply("styled"),
        reply("unused"),
      ]);
      await h.session.prompt("build the app to spec");
      await h.settle();

      assert.match(looksPrompt, /Polish pass 1\/1/, "a looks pass on the screen that changed");
      const run = JSON.parse(fs.readFileSync(path.join(h.cwd, ".pi/blueprint/run.json"), "utf8"));
      assert.equal(run.status, "done");
      assert.equal(run.looksPasses, 1);
      assert.equal(run.stage, null);
      assert.ok(notes.some((n) => /How it looks: 1 design pass/.test(n)), notes.join("\n---\n"));
      assert.equal(h.faux.getPendingResponseCount(), 1);
    } finally {
      h.dispose();
    }
  });

  it("Best: an item a person uses is proven only once it says which deeper cases it handles", async () => {
    const h = await createHarness({
      extensions: [planExt, autopilotExt],
      ui: {
        ...approvingUi(),
        select: (async (title: string, options: string[]) =>
          title.startsWith("Autopilot") ? "Start" : title === "Time budget" ? "No time limit" : title === "Effort" ? options.find((o) => o.startsWith("Best")) : options[0]) as never,
      },
    });
    try {
      writeProjectConfig(h.cwd, "verify.config.json", APP_VERIFY_CONFIG);
      writeProjectConfig(h.cwd, "autopilot.config.json", { checkpoints: false });
      fs.mkdirSync(path.join(h.cwd, ".pi/blueprint"), { recursive: true });
      fs.writeFileSync(path.join(h.cwd, BLUEPRINT), MOMENT_BP());
      seedSources(h.cwd);
      let brief = "";
      h.faux.setResponses([
        call("start_autopilot", { goal: "app" }),
        (c) => ((brief = lastText(c)), call("write", { path: "a.app", content: "fixed" })),
        reply("R-01 built"),
        call("write", { path: BLUEPRINT, content: MOMENT_BP(" · cases: n/a — opening a file has no input to get wrong") }),
        reply("cases added"),
        call("write", { path: "b.app", content: "done" }),
        reply("R-02 built"),
        call("works_report", { moment: "M-01", gaps: [], none_reason: "both files say what they should" }),
        reply("checked"),
        reply("unused"),
      ]);
      await h.session.prompt("build the app to spec");
      await h.settle();

      assert.match(brief, /How it works \(effort Best\): before building, add `· cases: …`/);
      const users = h.userMessages();
      assert.ok(users.some((m) => /R-01 is not proven yet/.test(m) && /no `cases:` field/.test(m)), "held back until it has cases");
      assert.match(readBp(h.cwd), /- \[x\] \*\*R-01\*\*/);
      const run = JSON.parse(fs.readFileSync(path.join(h.cwd, ".pi/blueprint/run.json"), "utf8"));
      assert.equal(run.status, "done");
      assert.deepEqual(run.effort, { looks: "best", works: "best" });
      assert.equal(run.works["M-01"].settled, true, "no gaps: no second round");
      assert.ok(!users.some((m) => /HOW IT WORKS M-01.*check 2\/2/.test(m)));
    } finally {
      h.dispose();
    }
  });

  it("Draft: builds every item on the model's word with no checks, then starts it once and hands over in playtest mode", async () => {
    const notes: string[] = [];
    const dialogs: string[] = [];
    const h = await createHarness({
      extensions: [planExt, autopilotExt, playtestExt],
      ui: {
        ...approvingUi(dialogs),
        select: (async (title: string, options: string[]) => {
          dialogs.push(title.split(/\r?\n/)[0]!);
          if (title.startsWith("Autopilot")) return "Start";
          if (title === "Time budget") return "No time limit";
          if (title === "Effort") return options.find((o) => o.startsWith("Draft"));
          return options[0];
        }) as never,
        notify: ((m: string) => void notes.push(m)) as never,
      },
    });
    try {
      writeProjectConfig(h.cwd, "verify.config.json", APP_VERIFY_CONFIG);
      writeProjectConfig(h.cwd, "autopilot.config.json", { checkpoints: false });
      fs.mkdirSync(path.join(h.cwd, ".pi/blueprint"), { recursive: true });
      fs.writeFileSync(path.join(h.cwd, BLUEPRINT), MOMENT_BP());
      seedSources(h.cwd);
      let brief = "";
      let buildTools: string[] = [];
      let checksWereOff = false;
      let finish = "";
      let finishTools: string[] = [];
      h.faux.setResponses([
        call("start_autopilot", { goal: "app" }),
        (c) => {
          brief = lastText(c);
          buildTools = seenBy(c).tools;
          checksWereOff = checksOff() && draftRunOn() && !playtestOn();
          // Would fail its evidence (verify wants "fixed"): a draft never asks.
          return call("write", { path: "a.app", content: "nearly" });
        },
        reply("R-01 built"),
        reply("R-02 looks built already"), // a stop without changes: nudged once
        reply("yes, it is there"), // stopped again: that counts as done
        (c) => {
          finish = lastText(c);
          finishTools = seenBy(c).tools;
          return call("hand_over", { did: ["built both files"], tryIt: ["open a.app"], watchFor: ["a draft: nothing was tested"] });
        },
        reply("over to you"),
        reply("unused"),
      ]);
      await h.session.prompt("build the app to spec");
      await h.settle();

      assert.match(brief, /^AUTOPILOT \(draft\) — next item R-01/m);
      assert.match(brief, /no tests, specs or checks/);
      assert.doesNotMatch(brief, /Evidence:/);
      assert.ok(checksWereOff, "the checks are off while the draft is built, without playtest's per-change hand-over");
      assert.ok(buildTools.includes("finish_autopilot"), "the run's own tools stay");
      assert.ok(!buildTools.includes("moment_check") && !buildTools.includes("hand_over"), buildTools.join(", "));

      const users = h.userMessages();
      assert.equal(users.filter((m) => /^AUTOPILOT \(draft\) — you stopped without changing anything/.test(m)).length, 1);
      assert.ok(!users.some((m) => /MOMENT CHECK|is not proven yet|re-check/.test(m)), "no checks at all");

      const bp = readBp(h.cwd);
      assert.match(bp, /- \[x\] \*\*R-01\*\*/);
      assert.match(bp, /- \[x\] \*\*R-02\*\*/);
      const run = JSON.parse(fs.readFileSync(path.join(h.cwd, ".pi/blueprint/run.json"), "utf8"));
      assert.equal(run.status, "done");
      assert.deepEqual(run.effort, { looks: "draft", works: "draft" });
      assert.deepEqual(run.unchecked, ["R-01", "R-02"]);
      assert.ok(notes.some((n) => /Not checked \(built as a draft\): R-01, R-02/.test(n)), notes.join(" | "));

      assert.match(finish, /every item is built/);
      assert.match(finish, /Start the app the way the user will/);
      assert.ok(finishTools.includes("hand_over"), "the last turn hands over");
      assert.ok(dialogs.some((d) => d.startsWith("Ready to test")), "the user gets the hand-over");
      assert.ok(playtestOn(), "playtest mode stays on after the draft");
      assert.ok(!draftRunOn());
      assert.equal(h.faux.getPendingResponseCount(), 1);
    } finally {
      setPlaytestSession(false);
      h.dispose();
    }
  });
});

describe("autopilot effort for a run under way", () => {
  it("/autopilot effort ultra changes a run started before effort existed; the status line shows it", async () => {
    const notes: string[] = [];
    const statuses = new Map<string, string | undefined>();
    const h = await createHarness({
      extensions: [planExt, autopilotExt],
      files: { [BLUEPRINT]: BP },
      ui: {
        notify: ((m: string) => void notes.push(m)) as never,
        setStatus: ((k: string, t: string | undefined) => void statuses.set(k, t)) as never,
      },
    });
    try {
      const runFile = path.join(h.cwd, ".pi/blueprint/run.json");
      const old = {
        status: "paused", goal: "app", scope: "v1", budgetMinutes: null, usedMs: 0, checkpoints: null, commits: [], attempts: {},
        marks: {}, manualBuilt: [], current: "R-02", stalls: 0, finished: 1, replanAt: 0, startedAt: new Date().toISOString(),
        unchecked: ["R-01"],
      };
      fs.writeFileSync(runFile, JSON.stringify(old));
      await h.session.prompt("/autopilot effort");
      assert.ok(notes.some((n) => /This run: Standard\. \/autopilot effort draft\|basic\|standard\|best\|ultra/.test(n)), notes.join("\n"));
      await h.session.prompt("/autopilot effort ultra");
      const saved = JSON.parse(fs.readFileSync(runFile, "utf8"));
      assert.deepEqual(saved.effort, { looks: "ultra", works: "ultra" });
      assert.equal(saved.current, "R-02", "the rest of the run is kept");
      assert.ok(notes.some((n) => /Effort for this run: Ultra/.test(n)));
      assert.match(statuses.get("autopilot") ?? "", /effort: Ultra/);

      // Down to Draft and back: a paused run keeps the checks on until it runs; draft parts stay listed.
      await h.session.prompt("/autopilot effort draft");
      assert.deepEqual(JSON.parse(fs.readFileSync(runFile, "utf8")).effort, { looks: "draft", works: "draft" });
      assert.ok(notes.some((n) => /Effort for this run: Draft.*No more checks/.test(n)));
      assert.ok(!draftRunOn(), "paused: nothing is building, so the checks are not switched off");
      await h.session.prompt("/autopilot effort best");
      assert.ok(notes.some((n) => /Effort for this run: Best.*1 part\(s\) built as a draft stay unchecked/.test(n)), notes.join(" | "));
    } finally {
      h.dispose();
    }
  });
});
