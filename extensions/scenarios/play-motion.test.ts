import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { transformSync } from "esbuild";
import { encodeRgbPng } from "../shared/motion-images";
import { quickMotionNote, watchReport, watchRequest } from "./play-motion";
import { ensureMotionHelper, motionHelperSource } from "./motion-helper";
import { buildSpecFromRecording, PLAY_SPEC_TEMPLATE } from "./play";

const W = 480;
const H = 270;

function hash(x: number, y: number): number {
  let v = (x * 374761393 + y * 668265263) | 0;
  v = (v ^ (v >>> 13)) * 1274126177;
  return ((v ^ (v >>> 16)) >>> 0) & 255;
}

/** A textured picture seen through a view shifted sideways by `vx`, as PNG bytes. */
function png(vx: number): Uint8Array {
  const rgb = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const g = 60 + (hash(Math.floor((x + vx) / 4), Math.floor(y / 4)) >> 1);
      rgb.set([g, g, g], (y * W + x) * 3);
    }
  }
  return encodeRgbPng(W, H, rgb);
}

function framesOnDisk(offsets: number[], everyMs: number): { dir: string; frames: Array<{ file: string; t: number }> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "motion-"));
  const frames = offsets.map((vx, k) => {
    const file = path.join(dir, `f${k}.png`);
    fs.writeFileSync(file, png(vx));
    return { file, t: k * everyMs };
  });
  return { dir, frames };
}

describe("play motion: forced on every step", () => {
  it("a shaking screen after a step is called out; a still one says nothing", () => {
    assert.match(quickMotionNote(framesOnDisk([0, 3, -2], 100).frames), /MOTION WARNING: the whole screen moved back and forth.*up to 3 px sideways.*play with watch/);
    assert.equal(quickMotionNote(framesOnDisk([0, 0, 0], 100).frames), "");
    assert.equal(quickMotionNote(undefined), "", "an old play session with one shot");
  });
});

describe("play motion: watch", () => {
  it("the report in words, a map and a frame sheet beside the frames", () => {
    const { dir, frames } = framesOnDisk([0, 2, -2, 2, -2, 2, -2, 2], 50);
    const r = watchReport(frames, dir, 4);
    assert.match(r.text, /MOTION \(measured/);
    assert.match(r.text, /WHOLE SCREEN SHAKES/);
    assert.match(r.text, /Picture 1 — what changed/);
    assert.deepEqual(r.images.map((p) => path.basename(p)), ["motion-4-map.png", "motion-4-frames.png"]);
    for (const p of r.images) assert.ok(fs.statSync(p).size > 1000);
  });

  it("asks are kept in bounds", () => {
    assert.equal(watchRequest(undefined), undefined);
    assert.deepEqual(watchRequest({}), { ms: 1000, frames: 20 });
    assert.deepEqual(watchRequest({ ms: 99_999, frames: 1 }), { ms: 5000, frames: 3 });
  });
});

describe("play motion: the browser side and the spec", () => {
  it("the play session script still parses with the burst in it", () => {
    assert.match(PLAY_SPEC_TEMPLATE, /const count = watch \? watch\.frames : 3;/);
    transformSync(PLAY_SPEC_TEMPLATE, { loader: "ts" });
  });

  it("a watched step becomes a motion measurement in the saved spec", () => {
    const spec = buildSpecFromRecording({
      name: "idle",
      title: "the level stays still",
      startUrl: "/",
      steps: [{ actions: [], settleMs: 0, watch: { ms: 1000, frames: 20 } }],
      hasConsoleHelper: false,
      hasMotionHelper: true,
    });
    assert.match(spec, /import \{ describeMotion, expectNoShake, expectStill, watchMotion \} from "\.\/helpers\/motion";/);
    assert.match(spec, /const motion1 = await watchMotion\(page, \{ ms: 1000, frames: 20 \}\);/);
    transformSync(spec, { loader: "ts" });
  });

  it("helpers/motion.ts runs in a spec: a shaking page fails expectNoShake, a still one passes expectStill", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "motion-helper-"));
    assert.equal(ensureMotionHelper(cwd, ".pi/scenarios"), true);
    assert.equal(ensureMotionHelper(cwd, ".pi/scenarios"), false, "same version: left alone");
    const file = path.join(cwd, ".pi/scenarios/helpers/motion.ts");
    assert.equal(fs.readFileSync(file, "utf8"), motionHelperSource());
    const helper = (await import(pathToFileURL(file).href)) as typeof import("../shared/motion-core") & {
      expectNoShake(page: unknown, o?: object): Promise<unknown>;
      expectStill(page: unknown, o?: object): Promise<unknown>;
    };
    const fakePage = (offsets: number[]) => {
      let k = 0;
      return { waitForTimeout: async () => {}, screenshot: async () => Buffer.from(png(offsets[k++ % offsets.length]!)) };
    };
    await assert.rejects(helper.expectNoShake(fakePage([0, 3, -3, 3, -3, 3]), { frames: 6 }), /should not shake[\s\S]*WHOLE SCREEN SHAKES/);
    await helper.expectStill(fakePage([0]), { frames: 5 });
    await assert.rejects(helper.expectStill(fakePage([0, 4, 8, 12, 16]), { frames: 5 }), /should stay still[\s\S]*moves steadily/);
  });
});
