import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { analyzeMotion, decodePng, describeMotion, toGray, type GrayFrame, type RgbaImage } from "./motion-core";
import { encodeRgbPng, frameSheet, motionMap } from "./motion-images";

const W = 640;
const H = 360;

function hash(x: number, y: number): number {
  let v = (x * 374761393 + y * 668265263) | 0;
  v = (v ^ (v >>> 13)) * 1274126177;
  return ((v ^ (v >>> 16)) >>> 0) & 255;
}

/** A textured scene seen through a view shifted by (vx, vy), with optional solid boxes on top. */
function scene(vx: number, vy: number, boxes: Array<{ x: number; y: number; s: number; v: number }> = []): RgbaImage {
  const data = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let g = 60 + (hash(Math.floor((x + vx) / 4), Math.floor((y + vy) / 4)) >> 1);
      for (const b of boxes) if (x >= b.x && x < b.x + b.s && y >= b.y && y < b.y + b.s) g = b.v;
      const i = (y * W + x) * 4;
      data[i] = g;
      data[i + 1] = g;
      data[i + 2] = g;
      data[i + 3] = 255;
    }
  }
  return { width: W, height: H, data };
}

function burst(n: number, everyMs: number, make: (k: number) => RgbaImage): GrayFrame[] {
  return Array.from({ length: n }, (_, k) => toGray(make(k), k * everyMs));
}

describe("motion: the whole screen", () => {
  it("a still screen is still", () => {
    const r = analyzeMotion(burst(10, 50, () => scene(0, 0)));
    assert.equal(r.camera.kind, "still");
    assert.equal(r.areas.length, 0);
    assert.equal(r.stillPct, 100);
    assert.match(describeMotion(r), /completely still/);
  });

  it("a shake back and forth is found, with how far and how often", () => {
    const jitter = [0, 3, -2, 3, -3, 2, -2, 3, -3, 2, 0, 3, -2, 3, -3, 2, -2, 3, -3, 2];
    const r = analyzeMotion(burst(20, 50, (k) => scene(jitter[k]!, k % 2 ? 1 : 0)));
    assert.equal(r.camera.kind, "shake", JSON.stringify(r.camera));
    assert.equal(r.camera.maxX, 3);
    assert.ok(r.camera.reversals >= 10);
    assert.match(describeMotion(r), /WHOLE SCREEN SHAKES.*up to 3 px sideways/);
  });

  it("even three frames show a shake (the quick check after every play step)", () => {
    const r = analyzeMotion(burst(3, 100, (k) => scene([0, 2, -1][k]!, 0)));
    assert.equal(r.camera.kind, "shake");
  });

  it("a steady scroll is a pan with a speed, not a shake", () => {
    const r = analyzeMotion(burst(11, 100, (k) => scene(-k * 2, 0))); // the view moves left: the picture moves right
    assert.equal(r.camera.kind, "pan", JSON.stringify(r.camera));
    assert.ok(Math.abs(r.camera.velocity!.x - 20) < 1, JSON.stringify(r.camera.velocity));
    assert.match(describeMotion(r), /moves steadily right \(about 20 px\/s/);
  });

  it("a flash: most of the screen changes without moving", () => {
    const r = analyzeMotion(burst(4, 50, (k) => (k === 2 ? { width: W, height: H, data: new Uint8Array(W * H * 4).fill(255) } : scene(0, 0))));
    assert.ok(r.flashes >= 1);
    assert.match(describeMotion(r), /FLASHES/);
  });
});

describe("motion: areas", () => {
  it("a blinking box goes back and forth, with its rate; the rest is still", () => {
    const r = analyzeMotion(burst(20, 50, (k) => scene(0, 0, Math.floor(k / 2) % 2 ? [{ x: 100, y: 100, s: 40, v: 255 }] : [])));
    assert.equal(r.camera.kind, "still");
    assert.equal(r.areas.length, 1);
    const a = r.areas[0]!;
    assert.equal(a.pattern, "back-and-forth");
    assert.ok(a.x <= 100 && a.x + a.w >= 140 && a.y <= 100 && a.y + a.h >= 140, JSON.stringify(a));
    assert.ok(a.hz && Math.abs(a.hz - 5.3) < 1.5, `blinks ~5 a second, got ${a.hz}`);
    assert.ok(r.stillPct > 90);
  });

  it("a moving box travels, with its direction and speed", () => {
    const r = analyzeMotion(burst(10, 100, (k) => scene(0, 0, [{ x: 100 + k * 10, y: 200, s: 24, v: 255 }])));
    const a = r.areas.find((x) => x.pattern === "travelling");
    assert.ok(a, JSON.stringify(r.areas));
    assert.ok(Math.abs(a!.velocity!.x - 100) < 15 && Math.abs(a!.velocity!.y) < 10, JSON.stringify(a!.velocity));
    assert.match(describeMotion(r), /something moves right, about 1\d\d px\/s/);
  });

  it("a box that appears once changed once, and when", () => {
    const r = analyzeMotion(burst(10, 100, (k) => scene(0, 0, k >= 4 ? [{ x: 300, y: 50, s: 32, v: 0 }] : [])));
    assert.equal(r.areas[0]?.pattern, "once");
    assert.equal(r.areas[0]?.at, 400);
  });

  it("a shaking screen with a moving thing: the shake is named, and the thing is found with the shake taken out", () => {
    const jitter = [0, 2, -2, 2, -2, 2, -2, 2, -2, 2];
    const r = analyzeMotion(burst(10, 100, (k) => scene(jitter[k]!, 0, [{ x: 100 + k * 10, y: 200, s: 24, v: 255 }])));
    assert.equal(r.camera.kind, "shake");
    assert.ok(r.areas.some((a) => a.y <= 200 && a.y + a.h >= 224), JSON.stringify(r.areas));
  });
});

describe("motion: PNG in and out, pictures", () => {
  it("decodes what it encodes, and draws the map and the sheet", () => {
    const img = scene(0, 0);
    const rgb = new Uint8Array(W * H * 3);
    for (let i = 0; i < W * H; i++) rgb.set(img.data.subarray(i * 4, i * 4 + 3), i * 3);
    const back = decodePng(encodeRgbPng(W, H, rgb));
    assert.equal(back.width, W);
    assert.deepEqual(back.data.subarray(0, 64), img.data.subarray(0, 64));

    const frames = Array.from({ length: 6 }, (_, k) => scene(0, 0, [{ x: 10 + k * 20, y: 10, s: 20, v: 255 }]));
    const r = analyzeMotion(frames.map((f, k) => toGray(f, k * 50)));
    const map = decodePng(motionMap(r, toGray(frames[0]!, 0)));
    assert.equal(map.width, W);
    const lit = (x: number, y: number) => map.data[(y * W + x) * 4]!;
    assert.equal(lit(50, 20), 255, "changed pixels are lit");
    assert.ok(lit(600, 300) < 100, "still pixels stay dark");
    const sheet = decodePng(frameSheet(frames));
    assert.ok(sheet.width > 400 && sheet.height > 200);
  });
});
