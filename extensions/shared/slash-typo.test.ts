import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { BUILTIN_COMMANDS, editDistance, fixSlashTypo } from "./slash-typo.ts";

const COMMANDS = [...BUILTIN_COMMANDS, "autopilot", "blueprint", "simple", "playtest", "polish", "skill:frontend"];

describe("fixSlashTypo", () => {
  it("corrects a near-miss and keeps the arguments", () => {
    assert.deepEqual(fixSlashTypo("/autpilot start", COMMANDS), { typed: "autpilot", command: "autopilot", text: "/autopilot start" });
    assert.equal(fixSlashTypo("/autopilto", COMMANDS)?.text, "/autopilot");
    assert.equal(fixSlashTypo("/blueprnt a snake game\nwith levels", COMMANDS)?.text, "/blueprint a snake game\nwith levels");
    assert.equal(fixSlashTypo("/modle", COMMANDS)?.command, "model");
    assert.equal(fixSlashTypo("/Autopilot status", COMMANDS)?.text, "/autopilot status");
  });

  it("leaves real commands, paths and ordinary messages alone", () => {
    assert.equal(fixSlashTypo("/autopilot start", COMMANDS), null);
    assert.equal(fixSlashTypo("/c/Users/me/file.txt is broken", COMMANDS), null);
    assert.equal(fixSlashTypo("/usr/bin/env fails", COMMANDS), null);
    assert.equal(fixSlashTypo("fix /autpilot please", COMMANDS), null);
    assert.equal(fixSlashTypo("/xyz", COMMANDS), null);
    assert.equal(fixSlashTypo("/somethingelse entirely", COMMANDS), null);
  });

  it("does not guess between two equally close commands", () => {
    assert.equal(fixSlashTypo("/xort", ["sort", "port"]), null);
  });
});

describe("editDistance", () => {
  it("counts a swap of neighbours as one edit", () => {
    assert.equal(editDistance("autopilto", "autopilot"), 1);
    assert.equal(editDistance("autpilot", "autopilot"), 1);
    assert.equal(editDistance("abc", "abc"), 0);
  });
});
