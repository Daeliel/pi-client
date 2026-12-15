import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BlueprintItem } from "../plan/blueprint";
import {
  casesBrief,
  casesGate,
  casesProblems,
  describeEffort,
  EFFORT_OPTIONS,
  effortFromOption,
  effortInPlay,
  EFFORTS,
  emptyLedger,
  isDraft,
  SIDE_EFFORTS,
  looksLevel,
  parseSecondOpinion,
  recordRound,
  roundInstructions,
  worksSummary,
  type WorksGap,
} from "./effort";
import { loadConfig } from "./config";

const item = (id: string, fields: Record<string, string>): BlueprintItem => ({ id, mark: " ", tier: "v1", title: `${id} title`, proves: "x.spec.ts", fields, line: 0 });
const gap = (should: string, seen = true, newFeature = false): WorksGap => ({ tried: "save a note", happened: "nothing shows", should, seen, newFeature });

describe("effort: levels", () => {
  it("Draft is the lowest level, for the whole run only; it has no checks", () => {
    assert.equal(EFFORTS[0], "draft");
    assert.ok(!SIDE_EFFORTS.includes("draft"), "a side on its own starts at Basic");
    assert.equal(describeEffort({ looks: "draft", works: "draft" }), "Draft");
    assert.equal(effortFromOption(EFFORT_OPTIONS.draft), "draft");
    assert.ok(isDraft({ looks: "draft", works: "draft" }));
    assert.ok(!isDraft({ looks: "basic", works: "basic" }));
    assert.equal(loadConfig(fs.mkdtempSync(path.join(os.tmpdir(), "eff-"))).worksChecks.draft, 0);
    assert.equal(casesBrief(item("R-01", { input: "types a note" }), "draft"), "");
  });


  it("one level sets both sides; separate sides say so", () => {
    assert.equal(describeEffort({ looks: "best", works: "best" }), "Best");
    assert.equal(describeEffort({ looks: "ultra", works: "standard" }), "Looks: Ultra · Works: Standard");
    assert.deepEqual(["basic", "standard", "best", "ultra"].map((e) => looksLevel(e as never)), ["basic", "standard", "showcase", "ultimate"]);
    assert.equal(effortFromOption(EFFORT_OPTIONS.best), "best");
    assert.equal(effortFromOption(undefined), null);
  });
  it("config: standard by default, rounds per level, bad values fall back", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "effort-"));
    try {
      assert.equal(loadConfig(dir).effort, "standard");
      assert.deepEqual(loadConfig(dir).worksChecks, { draft: 0, basic: 0, standard: 1, best: 2, ultra: 3 });
      fs.mkdirSync(path.join(dir, ".pi"));
      fs.writeFileSync(path.join(dir, ".pi", "autopilot.config.json"), JSON.stringify({ effort: "max", worksChecks: { best: 4, ultra: 99 } }));
      const c = loadConfig(dir);
      assert.equal(c.effort, "standard");
      assert.equal(c.worksChecks.best, 4);
      assert.equal(c.worksChecks.ultra, 5);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("effort: deeper criteria", () => {
  const person = item("R-01", { input: "type a note and press Save", moment: "M-01" });
  const engine = item("R-02", {});
  it("only Best and Ultra ask, and only items a person uses", () => {
    assert.deepEqual(casesProblems([person, engine], "standard"), []);
    assert.match(casesProblems([person, engine], "best")[0]!, /R-01 has no `cases:` field.*wrong or unusual input/);
    assert.doesNotMatch(casesProblems([person, engine], "best")[0]!, /R-02/);
    assert.match(casesProblems([person], "ultra")[0]!, /keyboard use/);
    assert.deepEqual(casesProblems([item("R-01", { input: "x", cases: "n/a — nothing to type" })], "ultra"), []);
  });
  it("the brief asks for the field, then for tests of what it lists; the proof waits for it", () => {
    assert.equal(casesBrief(person, "standard"), "");
    assert.match(casesBrief(person, "best"), /before building, add `· cases: …`/);
    const withCases = item("R-01", { input: "x", cases: "empty note, failed save" });
    assert.match(casesBrief(withCases, "best"), /must also test these cases — empty note, failed save/);
    assert.match(casesGate(person, "best") ?? "", /no `cases:` field/);
    assert.equal(casesGate(withCases, "best"), null);
    assert.equal(casesGate(engine, "ultra"), null);
  });
  it("blueprint_check uses the run's effort, else the configured one", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "effort-"));
    try {
      const bp = ".pi/blueprint/BLUEPRINT.md";
      assert.equal(effortInPlay(dir, bp, "standard"), "standard");
      fs.mkdirSync(path.join(dir, ".pi/blueprint"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".pi/blueprint/run.json"), JSON.stringify({ status: "paused", effort: { looks: "basic", works: "ultra" } }));
      assert.equal(effortInPlay(dir, bp, "standard"), "ultra");
      fs.writeFileSync(path.join(dir, ".pi/blueprint/run.json"), JSON.stringify({ status: "done", effort: { looks: "basic", works: "ultra" } }));
      assert.equal(effortInPlay(dir, bp, "best"), "best");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("effort: how it works", () => {
  it("seen gaps are fixed, guesses reported, new features go to later", () => {
    const ledger = emptyLedger();
    const r = recordRound(ledger, [gap("a Saved note appears"), gap("it remembers the draft", false), gap("export to PDF", true, true)], 3);
    assert.equal(r.fix.length, 1);
    assert.equal(r.guesses.length, 1);
    assert.equal(r.later.length, 1);
    assert.equal(ledger.settled, false);
    const text = roundInstructions("M-02", r);
    assert.match(text, /Fix these now, within M-02's items only.*`Fixing: <gap>`/s);
    assert.match(text, /## later/);
    assert.match(text, /Not seen in the running app, so not fixed now/);
  });
  it("a gap not named again is fixed; named again it repeats; named too often it is left for the person", () => {
    const ledger = emptyLedger();
    recordRound(ledger, [gap("a Saved note appears")], 3);
    const again = recordRound(ledger, [gap("a Saved note appears")], 3);
    assert.equal(again.fix[0]?.namings, 2);
    assert.match(roundInstructions("M-01", again), /named 2x — the last fix did not land/);
    const third = recordRound(ledger, [gap("a Saved note appears")], 3);
    assert.equal(third.exhausted.length, 1);
    assert.equal(ledger.settled, true);
    const fresh = emptyLedger();
    recordRound(fresh, [gap("a Saved note appears")], 3);
    const next = recordRound(fresh, [], 3);
    assert.equal(next.resolved.length, 1);
    assert.equal(fresh.settled, true);
    assert.match(worksSummary({ "M-01": ledger, "M-02": fresh }).join("\n"), /2 gap\(s\) found · 1 fixed.*Needs you: save a note/s);
  });
  it("reads a second reviewer's lines; NONE means nothing", () => {
    assert.deepEqual(parseSecondOpinion("NONE"), []);
    assert.deepEqual(parseSecondOpinion("1. Typing a long name — it overflows — it should wrap\n- Pressing Enter — nothing — it should save\nok"), [
      "Typing a long name — it overflows — it should wrap",
      "Pressing Enter — nothing — it should save",
    ]);
  });
});
