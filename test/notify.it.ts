import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import notifyExt, { doneMessage, SETTLE_GRACE_MS, setSender, toastScript } from "../extensions/notify/index";
import { ensureFocusSource, FOCUS_SOURCE, focusFiles, handlerCommand } from "../extensions/notify/focus";
import playtestExt, { GOOD } from "../extensions/playtest/index";
import { setPlaytestSession } from "../extensions/shared/playtest";
import { call, createHarness, reply, writeProjectConfig } from "./harness";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function catchNotes(): Array<{ title: string; body: string }> {
  const sent: Array<{ title: string; body: string }> = [];
  setSender((title, body) => void sent.push({ title, body }));
  return sent;
}

describe("notify", () => {
  it("a long run that ends says what it did; a short one stays quiet", async () => {
    const sent = catchNotes();
    const h = await createHarness({ extensions: [notifyExt], ui: {} });
    try {
      writeProjectConfig(h.cwd, "notify.config.json", { minSeconds: 0 });
      h.faux.setResponses([reply("Renamed the save button.\n\nIt now reads Save game."), reply("Should the old saves be kept?")]);
      await h.session.prompt("rename the save button");
      await h.settle();
      await wait(SETTLE_GRACE_MS + 200);
      assert.equal(sent.length, 1);
      assert.match(sent[0]!.title, /^Pi · /);
      assert.equal(sent[0]!.body, "Done: Renamed the save button.");
      await h.session.prompt("and the saves?");
      await h.settle();
      await wait(SETTLE_GRACE_MS + 200);
      assert.equal(sent[1]!.body, "Has a question: Should the old saves be kept?");

      writeProjectConfig(h.cwd, "notify.config.json", { minSeconds: 60 });
      h.faux.setResponses([reply("ok")]);
      await h.session.prompt("thanks");
      await h.settle();
      await wait(SETTLE_GRACE_MS + 200);
      assert.equal(sent.length, 2, "a short run ends quietly");
    } finally {
      setSender(null);
      h.dispose();
    }
  });

  for (const order of ["notify first", "playtest first"]) {
    it(`a run that ends in a dialog: one notification, naming it (${order})`, async () => {
      const sent = catchNotes();
      const exts = order === "notify first" ? [notifyExt, playtestExt] : [playtestExt, notifyExt];
      const h = await createHarness({
        extensions: exts,
        ui: { select: (async () => (await wait(50), GOOD)) as never },
      });
      try {
        writeProjectConfig(h.cwd, "notify.config.json", { minSeconds: 0 });
        await h.session.prompt("/playtest on");
        h.faux.setResponses([
          call("write", { path: "a.app", content: "v1" }),
          call("hand_over", { did: ["a.app exists"], tryIt: ["open a.app"], watchFor: [] }),
          reply("Handed over."),
          reply("unused"),
        ]);
        await h.session.prompt("build a.app");
        await h.settle();
        await wait(SETTLE_GRACE_MS + 200);
        assert.deepEqual(
          sent.map((s) => s.body),
          ["Waiting for you: Ready to test"],
        );
      } finally {
        setPlaytestSession(false);
        setSender(null);
        h.dispose();
      }
    });
  }

  it("what a finished run comes down to", () => {
    assert.equal(doneMessage({ text: "", error: "429 rate limited" }, "none"), "Stopped with an error: 429 rate limited");
    assert.match(doneMessage({ text: "R-03 done" }, "ended"), /^Autopilot run ended/);
    assert.match(doneMessage({ text: "stuck" }, "running"), /^Autopilot stopped and is waiting/);
    assert.equal(doneMessage({ text: "## Summary\n- fixed it" }, "none"), "Done: Summary");
    assert.equal(doneMessage(null, "none"), "Done — ready for you.");
    assert.ok(doneMessage({ text: "x".repeat(300) }, "none").length <= 120);
  });

  it("the toast script survives quotes in the text and uses an app id Windows shows", () => {
    const s = toastScript("Pi · it's", "Done: don't panic");
    assert.match(s, /CreateTextNode\('Pi · it''s'\)/);
    assert.match(s, /CreateTextNode\('Done: don''t panic'\)/);
    assert.doesNotMatch(s, /Register-ObjectEvent|Find-PiWindow/, "without Pi's process id it only shows the toast");
    assert.match(s, /CreateToastNotifier\('\{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7\}\\WindowsPowerShell\\v1\.0\\powershell\.exe'\)/);
  });

  it("with Pi's process id, the toast links to Pi's window, builds the handler once and registers it", () => {
    const files = { source: "C:\\Users\\me\\.pi\\notify-focus-v1.cs", exe: "C:\\Users\\me\\.pi\\notify-focus-v1.exe" };
    const s = toastScript("t", "b", { pid: 4242, ...files });
    assert.match(s, /AttachConsole\(\[uint32\]4242\)/);
    assert.ok(s.includes(`if (-not (Test-Path $exe)) { Add-Type -Path '${files.source}' -OutputAssembly $exe -OutputType WindowsApplication`));
    assert.match(s, /\$key = 'HKCU:\\Software\\Classes\\pi-focus'/);
    assert.ok(s.includes(`$cmd = '${handlerCommand(files.exe)}'`), "the handler is the program, not a script Windows refuses to start");
    assert.match(s, /SetAttribute\('launch', "pi-focus:\$\(\[long\]\$target\)"\)/);
    // Finding the window happens before the toast is built, and nothing there can stop the toast.
    assert.ok(s.indexOf("SetAttribute('launch'") < s.indexOf(".Show("));
    assert.ok(s.indexOf("} catch {}") < s.indexOf(".Show("));
    assert.doesNotMatch(s, /Register-ObjectEvent|Wait-Event/, "nothing waits in the background");
    assert.equal(toastScript("t", "b", { pid: Number.NaN, ...files }), toastScript("t", "b"), "no usable id: a plain toast");
  });

  it("the handler acts only on a window number, keeps asking while the popup holds the focus, and its source is rewritten only when it changed", () => {
    assert.ok(FOCUS_SOURCE.includes('Regex.Match(link, @"^pi-focus:/*(\\d{1,20})/?$")'));
    assert.match(FOCUS_SOURCE, /if \(!IsWindow\(h\)\) \{ Log\(link, "that window is gone"\); return; \}/);
    assert.match(FOCUS_SOURCE, /TotalSeconds < 3/);
    assert.doesNotMatch(FOCUS_SOURCE, /keybd_event|AttachThreadInput/, "no key presses or input tricks");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "notify-focus-"));
    try {
      const old = path.join(home, ".pi");
      fs.mkdirSync(old, { recursive: true });
      fs.writeFileSync(path.join(old, "notify-focus.ps1"), "old script");
      fs.writeFileSync(path.join(old, "notify-focus-v0.exe"), "old program");
      const files = ensureFocusSource(home)!;
      assert.deepEqual(files, focusFiles(home));
      assert.equal(fs.readFileSync(files.source, "utf8"), FOCUS_SOURCE);
      assert.deepEqual(fs.readdirSync(old).sort(), [path.basename(files.source)], "older handlers are removed");

      fs.writeFileSync(files.exe, "built");
      const t = new Date(Date.now() - 60_000);
      fs.utimesSync(files.source, t, t);
      ensureFocusSource(home);
      // File systems keep times at different precision (Linux gave …835.999 for …836): allow a little.
      assert.ok(Math.abs(fs.statSync(files.source).mtimeMs - t.getTime()) < 5, "unchanged: not written again");
      assert.ok(fs.existsSync(files.exe), "unchanged: the built program stays");
      fs.writeFileSync(files.source, "changed");
      ensureFocusSource(home);
      assert.equal(fs.readFileSync(files.source, "utf8"), FOCUS_SOURCE, "out of date: rewritten");
      assert.ok(!fs.existsSync(files.exe), "and the program is built again");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
