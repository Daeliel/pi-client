import { deflateSync } from "node:zlib";
import type { GrayFrame, MotionReport, RgbaImage } from "./motion-core";

/**
 * Pictures of a motion report, for a model that can see: one image says more than a slideshow.
 * - map: the first frame, dimmed, with every changed pixel lit — brighter and yellower the more
 *   often it changed — and a box round each area the report lists.
 * - sheet: frames from the burst side by side, in order (left to right, top to bottom).
 */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 255]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(name: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  for (let i = 0; i < 4; i++) out[4 + i] = name.charCodeAt(i);
  out.set(body, 8);
  view.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
  return out;
}

/** RGB image (3 bytes a pixel) to PNG bytes. */
export function encodeRgbPng(width: number, height: number, rgb: Uint8Array): Uint8Array {
  const raw = new Uint8Array((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), y * (width * 3 + 1) + 1);
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** The "what changed" map, at analysis size. */
export function motionMap(report: MotionReport, first: GrayFrame): Uint8Array {
  const { w, h, counts, pairs, scale } = report.heat;
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    const base = Math.round(first.px[i]! * 0.3);
    const n = counts[i]!;
    if (n === 0) {
      rgb[i * 3] = base;
      rgb[i * 3 + 1] = base;
      rgb[i * 3 + 2] = base;
      continue;
    }
    const r = Math.min(1, n / Math.max(1, pairs));
    rgb[i * 3] = 255;
    rgb[i * 3 + 1] = Math.round(60 + 195 * r);
    rgb[i * 3 + 2] = Math.round(40 * r);
  }
  const box = (x0: number, y0: number, x1: number, y1: number) => {
    const put = (x: number, y: number) => {
      if (x < 0 || y < 0 || x >= w || y >= h) return;
      rgb[(y * w + x) * 3] = 0;
      rgb[(y * w + x) * 3 + 1] = 200;
      rgb[(y * w + x) * 3 + 2] = 255;
    };
    for (let x = x0; x <= x1; x++) {
      put(x, y0);
      put(x, y1);
    }
    for (let y = y0; y <= y1; y++) {
      put(x0, y);
      put(x1, y);
    }
  };
  for (const a of report.areas.slice(0, 6)) {
    box(Math.floor(a.x / scale), Math.floor(a.y / scale), Math.min(w - 1, Math.floor((a.x + a.w) / scale) - 1), Math.min(h - 1, Math.floor((a.y + a.h) / scale) - 1));
  }
  return encodeRgbPng(w, h, rgb);
}

/** Up to `max` frames side by side, in order, each at most `tileWidth` wide. */
export function frameSheet(frames: RgbaImage[], opts: { max?: number; cols?: number; tileWidth?: number } = {}): Uint8Array {
  const max = Math.min(opts.max ?? 9, frames.length);
  const picks = Array.from({ length: max }, (_, i) => frames[Math.round((i * (frames.length - 1)) / Math.max(1, max - 1))]!);
  const cols = Math.min(opts.cols ?? 3, picks.length);
  const rows = Math.ceil(picks.length / cols);
  const first = picks[0]!;
  const f = Math.max(1, Math.ceil(first.width / (opts.tileWidth ?? 400)));
  const tw = Math.floor(first.width / f);
  const th = Math.floor(first.height / f);
  const gap = 4;
  const W = cols * tw + (cols - 1) * gap;
  const H = rows * th + (rows - 1) * gap;
  const rgb = new Uint8Array(W * H * 3).fill(255);
  picks.forEach((img, i) => {
    const ox = (i % cols) * (tw + gap);
    const oy = Math.floor(i / cols) * (th + gap);
    for (let y = 0; y < th; y++) {
      for (let x = 0; x < tw; x++) {
        let r = 0;
        let g = 0;
        let b = 0;
        for (let dy = 0; dy < f; dy++) {
          let s = ((y * f + dy) * img.width + x * f) * 4;
          for (let dx = 0; dx < f; dx++, s += 4) {
            r += img.data[s]!;
            g += img.data[s + 1]!;
            b += img.data[s + 2]!;
          }
        }
        const n = f * f;
        const o = ((oy + y) * W + ox + x) * 3;
        rgb[o] = r / n;
        rgb[o + 1] = g / n;
        rgb[o + 2] = b / n;
      }
    }
  });
  return encodeRgbPng(W, H, rgb);
}
