import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileUrl, keepCopy, mediaKind, mentionsShowing, screenArgs, showName, SIMPLE_PROMPT, validateDemo, type DemoAction } from "./media";

describe("show: simple mode", () => {
  it("asks for plain, short replies that show instead of explain", () => {
    assert.match(SIMPLE_PROMPT, /never seen code/);
    assert.match(SIMPLE_PROMPT, /show_user/);
    assert.match(SIMPLE_PROMPT, /"It works" comes with a picture or a recording/);
  });
  it("the show tools are offered when a request is about showing", () => {
    for (const t of ["show me how it looks", "record a demo of the login", "take a screenshot", "make a video of it"]) assert.ok(mentionsShowing(t), t);
    for (const t of ["fix the login bug", "rename the button", "showcase page copy"]) assert.ok(!mentionsShowing(t), t);
  });
});

describe("show: files", () => {
  it("knows pictures from videos", () => {
    assert.equal(mediaKind("a/shot.PNG"), "image");
    assert.equal(mediaKind("demo.webm"), "video");
    assert.equal(mediaKind("notes.txt"), null);
  });
  it("names files by time and what they show", () => {
    assert.equal(showName("The new start screen!", ".png", new Date(2026, 11, 6, 14, 3, 9)), "2026-12-06-140309-the-new-start-screen.png");
  });
  it("keeps a copy in .pi/show, kept out of git", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "show-"));
    try {
      fs.writeFileSync(path.join(dir, "shot.png"), "x");
      const kept = keepCopy(dir, "shot.png", "start");
      assert.equal(path.dirname(kept), path.join(dir, ".pi", "show"));
      assert.equal(fs.readFileSync(path.join(dir, ".pi", "show", ".gitignore"), "utf8"), "*\n");
      assert.equal(keepCopy(dir, kept, "again"), kept, "a file already there is not copied again");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("links local files", () => {
    assert.match(fileUrl(path.resolve("/tmp/a b.png")), /^file:\/\/\/.*a%20b\.png$/);
  });
});

describe("show: recording the screen", () => {
  it("Windows records one window by title, or the desktop", () => {
    const w = screenArgs({ window: "My Game" }, 30, "out.mp4", "win32");
    assert.ok("args" in w && w.args.includes("title=My Game") && w.args.includes("gdigrab"));
    const d = screenArgs({ screen: true }, 30, "out.mp4", "win32");
    assert.ok("args" in d && d.args.includes("desktop"));
    assert.ok("args" in w && w.args[w.args.indexOf("-t") + 1] === "30", "it ends by itself");
  });
  it("elsewhere only the whole screen, and says why not otherwise", () => {
    assert.ok("error" in screenArgs({ window: "x" }, 5, "o.mp4", "darwin"));
    assert.ok("args" in screenArgs({ screen: true }, 5, "o.mp4", "darwin"));
    assert.ok("args" in screenArgs({ screen: true }, 5, "o.mp4", "linux", { DISPLAY: ":0" }));
    const wayland = screenArgs({ screen: true }, 5, "o.mp4", "linux", { WAYLAND_DISPLAY: "wayland-0" });
    assert.ok("error" in wayland && /Wayland/.test(wayland.error));
  });
});

describe("show: web demos", () => {
  it("takes play's actions plus captions", () => {
    const ok: DemoAction[] = [{ do: "caption", text: "Press start" }, { do: "click", text: "Start" }, { do: "press", key: "ArrowLeft" }, { do: "wait", ms: 500 }];
    assert.equal(validateDemo(ok), null);
  });
  it("reports the bad action by its place in the whole list", () => {
    assert.match(validateDemo([{ do: "wait", ms: 100 }, { do: "click" } as DemoAction]) ?? "", /^action 2 \(click\)/);
    assert.match(validateDemo([{ do: "caption", text: "" }]) ?? "", /caption.*needs text/);
    assert.match(validateDemo([]) ?? "", /at least one/);
    assert.match(validateDemo(Array.from({ length: 61 }, () => ({ do: "wait", ms: 10 }) as DemoAction)) ?? "", /at most 60/);
  });
});
