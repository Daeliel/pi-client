import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ChangeWindow, newPaths, noteShellRun } from "./changes";

function project(withGit: boolean): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-client-changes-"));
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "a.js"), "export const a = 1;\n");
  fs.writeFileSync(path.join(dir, "src", "b.js"), "export const b = 1;\n");
  fs.writeFileSync(path.join(dir, "dirty.js"), "one\n");
  if (withGit) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    git("add", "-A");
    git("commit", "-q", "-m", "start");
  }
  return dir;
}

/** A later modification time, whatever the file system's clock resolution. */
function touchLater(file: string, text: string) {
  fs.writeFileSync(file, text);
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(file, t, t);
}

for (const withGit of [true, false]) {
  describe(`change window (${withGit ? "git" : "no git"})`, () => {
    it("sees edits, new files, deletions and renames made by any means — and nothing when nothing changed", () => {
      const dir = project(withGit);
      try {
        const w = new ChangeWindow();
        w.start(dir);
        noteShellRun(); // the model ran a command: the window looks
        assert.deepEqual(w.changed(), []);

        touchLater(path.join(dir, "src", "a.js"), "export const a = 2;\n");
        fs.writeFileSync(path.join(dir, "src", "new.js"), "export const n = 1;\n");
        fs.rmSync(path.join(dir, "src", "b.js"));
        assert.deepEqual(w.changed(), ["src/a.js", "src/b.js", "src/new.js"]);

        w.restart();
        noteShellRun();
        assert.deepEqual(w.changed(), [], "settled changes are not found again");
        fs.renameSync(path.join(dir, "src", "new.js"), path.join(dir, "src", "moved.js"));
        assert.deepEqual(w.changed(), ["src/moved.js", "src/new.js"]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("a file that was already changed when the window opened counts only if it changes again", () => {
      const dir = project(withGit);
      try {
        touchLater(path.join(dir, "dirty.js"), "two\n");
        const w = new ChangeWindow();
        w.restart(dir);
        noteShellRun();
        assert.deepEqual(w.changed(), []);
        const t = new Date(Date.now() + 9000);
        fs.writeFileSync(path.join(dir, "dirty.js"), "three\n");
        fs.utimesSync(path.join(dir, "dirty.js"), t, t);
        assert.deepEqual(w.changed(), ["dirty.js"]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("finds nothing when the model ran no command: a dev server, a log or the user changed it", () => {
      const dir = project(withGit);
      try {
        const w = new ChangeWindow();
        w.restart(dir);
        touchLater(path.join(dir, "src", "a.js"), "export const a = 9;\n");
        assert.deepEqual(w.changed(), []);
        noteShellRun(`call-a-${withGit}`);
        assert.deepEqual(w.changed(), [], "a later command does not claim what changed before it");
        touchLater(path.join(dir, "src", "a.js"), "export const a = 10;\n");
        assert.deepEqual(w.changed(), ["src/a.js"], "what changes after the command does count");
        w.restart(dir);
        noteShellRun(`call-a-${withGit}`);
        touchLater(path.join(dir, "src", "b.js"), "export const b = 9;\n");
        assert.deepEqual(w.changed(), [], "the same call seen by another extension is not a new command");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("leaves lock files out", () => {
      const dir = project(withGit);
      try {
        const w = new ChangeWindow();
        w.restart(dir);
        noteShellRun();
        fs.writeFileSync(path.join(dir, "package-lock.json"), "{}\n");
        assert.deepEqual(w.changed(), []);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}

describe("change window and commits", () => {
  it("work committed since the window opened is still a change; work only committed is not", () => {
    const dir = project(true);
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
      touchLater(path.join(dir, "dirty.js"), "two\n"); // changed before the window
      const w = new ChangeWindow();
      w.restart(dir);
      noteShellRun();
      touchLater(path.join(dir, "src", "a.js"), "export const a = 3;\n"); // changed inside it
      git("add", "-A");
      git("commit", "-q", "-m", "checkpoint");
      assert.deepEqual(w.changed(), ["src/a.js"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("newPaths", () => {
  it("drops paths already known under another spelling", () => {
    const cwd = path.resolve("/tmp/x");
    assert.deepEqual(newPaths(cwd, [path.join(cwd, "src", "a.js"), "b.js"], ["src/a.js", "b.js", "c.js"]), ["c.js"]);
  });
});
