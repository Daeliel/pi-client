import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import videoExt from "../extensions/video/index";
import { call, createHarness, reply, seenBy } from "./harness";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status === 0;

/** A 2-second test video; `crop` x/y expressions move the view (n is the frame number). */
function makeVideo(dir: string, name: string, x: string): string {
  const file = path.join(dir, name);
  const r = spawnSync(
    "ffmpeg",
    ["-hide_banner", "-y", "-f", "lavfi", "-i", "testsrc=size=680x400:rate=30", "-t", "2", "-vf", `crop=640:360:${x}:20`, "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "12", file],
    { windowsHide: true },
  );
  assert.equal(r.status, 0, r.stderr?.toString().slice(-500));
  return file;
}

describe("analyze_motion", { skip: hasFfmpeg ? false : "ffmpeg is not installed" }, () => {
  it("is offered when the user talks about shaking, and measures a shaking video as shaking; a steady one as not", async () => {
    const h = await createHarness({ extensions: [videoExt] });
    try {
      makeVideo(h.cwd, "shaky.mp4", "20+5*mod(floor(n/2)\\,2)");
      makeVideo(h.cwd, "steady.mp4", "20");
      let tools: string[] = [];
      const results: string[] = [];
      const text = (c: unknown) => {
        const last = seenBy(c as never).last as { content?: Array<{ type: string; text?: string }> };
        return (last.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
      };
      h.faux.setResponses([
        (c) => ((tools = seenBy(c).tools), call("analyze_motion", { path: "shaky.mp4" })),
        (c) => (results.push(text(c)), call("analyze_motion", { path: "steady.mp4" })),
        (c) => (results.push(text(c)), reply("measured")),
        reply("unused"),
      ]);
      await h.session.prompt("the level keeps shaking, can you check the recording?");
      await h.settle();

      assert.ok(tools.includes("analyze_motion"), "offered for talk of shaking");
      assert.match(results[0]!, /WHOLE SCREEN SHAKES.*up to 5 px sideways/, results[0]);
      assert.doesNotMatch(results[1]!, /SHAKES/, results[1]);
      assert.match(results[1]!, /Whole screen: does not shift/);
      assert.ok(fs.existsSync(path.join(h.cwd, ".pi/motion/shaky-0-map.png")), "the map stays for the person too");
    } finally {
      h.dispose();
    }
  });
});
