import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ensureWordDelete, WORD_DELETE_ACTION } from "./keybindings";

function withDir(run: (file: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keys-"));
  try {
    run(path.join(dir, "agent", "keybindings.json"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;

describe("Ctrl+Backspace deletes a word", () => {
  it("creates the file when there is none, and is quiet the second time", () => {
    withDir((file) => {
      assert.equal(ensureWordDelete(file), "added");
      assert.deepEqual(read(file)[WORD_DELETE_ACTION], ["ctrl+w", "alt+backspace", "ctrl+backspace"]);
      assert.equal(ensureWordDelete(file), "present");
    });
  });
  it("keeps the other bindings in the file", () => {
    withDir((file) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "﻿" + JSON.stringify({ "tui.editor.cursorUp": ["up", "ctrl+p"] }));
      assert.equal(ensureWordDelete(file), "added");
      assert.deepEqual(read(file)["tui.editor.cursorUp"], ["up", "ctrl+p"]);
    });
  });
  it("never changes the person's own choice, or a file it cannot read", () => {
    withDir((file) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ [WORD_DELETE_ACTION]: "ctrl+w" }));
      assert.equal(ensureWordDelete(file), "user-choice");
      assert.equal(read(file)[WORD_DELETE_ACTION], "ctrl+w");
      fs.writeFileSync(file, "{ not json");
      assert.equal(ensureWordDelete(file), "unreadable");
      assert.equal(fs.readFileSync(file, "utf8"), "{ not json");
    });
  });
});
