import { inflateSync } from "node:zlib";

/**
 * Motion analysis: a burst of frames in, what moved out — in words a model can act on.
 *
 * Models are poor at spotting a 3-pixel jitter by comparing separate pictures, and a
 * screenshot per step cannot show movement at all. This measures it instead:
 * - camera: is the whole picture shifting (shake back and forth, a steady pan, jumps)?
 *   Each frame is aligned to the first (coarse-to-fine search); the shift series is read
 *   for reversals and, with a small DFT, for how often it repeats.
 * - flashes: frames where most of the screen changes with no shift (a redraw flash).
 * - areas: with the camera shift taken out, which parts changed, how often, and how —
 *   once, back and forth (a loop or flicker, with its rate), travelling (direction, speed),
 *   or changing all the time.
 * - heat: per pixel, in how many frame pairs it changed — the "changed is brighter" picture.
 *
 * SELF-CONTAINED on purpose (only node:zlib): the same source is copied into projects as the
 * Playwright helper helpers/motion.ts (scenarios engine), so specs measure motion the same way.
 */

export interface RgbaImage {
  width: number;
  height: number;
  /** RGBA, 8 bits per channel. */
  data: Uint8Array;
}

/** A frame reduced for analysis: grayscale, shrunk by an integer `scale`. */
export interface GrayFrame {
  w: number;
  h: number;
  /** Page pixels per analysis pixel. */
  scale: number;
  px: Uint8Array;
  /** Milliseconds since the first frame. */
  t: number;
}

export type CameraKind = "still" | "shake" | "pan" | "jumps";

export interface MotionArea {
  /** Page pixels. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Frame pairs in which it changed. */
  changedPairs: number;
  pattern: "once" | "back-and-forth" | "travelling" | "changing";
  /** Back and forth: about how many times a second it repeats. */
  hz?: number;
  /** Travelling: page pixels per second. */
  velocity?: { x: number; y: number };
  /** Once: when, in ms. */
  at?: number;
  /** Back and forth in the shake's own rhythm: most likely what the shake leaves at edges, not motion of its own. */
  echo?: boolean;
}

export interface MotionReport {
  frames: number;
  seconds: number;
  /** Frames per second actually captured. */
  fps: number;
  /** Page pixels. */
  width: number;
  height: number;
  camera: {
    kind: CameraKind;
    /** Largest shift from the first frame, page pixels. */
    maxX: number;
    maxY: number;
    /** Pairs in which the whole picture shifted, of all pairs. */
    movedPairs: number;
    pairs: number;
    /** Times the shift changed direction. */
    reversals: number;
    /** Shake: about how many times a second it goes back and forth. */
    hz?: number;
    /** Pan: page pixels per second. */
    velocity?: { x: number; y: number };
    /** Shift of every frame from the first, page pixels. */
    offsets: Array<{ x: number; y: number }>;
  };
  /** Pairs where most of the screen changed without a shift (a flash or full redraw). */
  flashes: number;
  areas: MotionArea[];
  /** Share of the screen that never changed, 0–100. */
  stillPct: number;
  /** Per analysis pixel: in how many pairs it changed (camera shift taken out). */
  heat: { w: number; h: number; scale: number; counts: Uint8Array; pairs: number };
}

/** Frames are analysed at most this wide: fine enough to see a 2-pixel shake on a 1280 page. */
export const MAX_ANALYSIS_WIDTH = 800;

/** A gray level difference that counts as changed (out of 255). */
const CHANGE_LEVEL = 24;

// ---------- PNG ----------

/** Decode a PNG (8-bit gray, gray+alpha, RGB, RGBA or palette; not interlaced) to RGBA. */
export function decodePng(buf: Uint8Array): RgbaImage {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (buf[i] !== sig[i]) throw new Error("not a PNG");
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let type = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let alpha: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (pos + 8 <= buf.length) {
    const len = view.getUint32(pos);
    const name = String.fromCharCode(buf[pos + 4]!, buf[pos + 5]!, buf[pos + 6]!, buf[pos + 7]!);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    if (name === "IHDR") {
      width = view.getUint32(pos + 8);
      height = view.getUint32(pos + 12);
      depth = body[8]!;
      type = body[9]!;
      interlace = body[12]!;
    } else if (name === "PLTE") palette = body;
    else if (name === "tRNS") alpha = body;
    else if (name === "IDAT") idat.push(body);
    else if (name === "IEND") break;
    pos += 12 + len;
  }
  if (depth !== 8 || interlace !== 0) throw new Error(`PNG with bit depth ${depth}${interlace ? ", interlaced" : ""} is not supported`);
  const channels = type === 0 ? 1 : type === 2 ? 3 : type === 3 ? 1 : type === 4 ? 2 : type === 6 ? 4 : 0;
  if (!channels) throw new Error(`PNG colour type ${type} is not supported`);
  let total = 0;
  for (const c of idat) total += c.length;
  const joined = new Uint8Array(total);
  let off = 0;
  for (const c of idat) {
    joined.set(c, off);
    off += c.length;
  }
  const raw = inflateSync(joined);
  const stride = width * channels;
  const pixels = new Uint8Array(stride * height);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? out[i - channels]! : 0;
      const b = prev[i]!;
      const c = i >= channels ? prev[i - channels]! : 0;
      let v = line[i]!;
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[i] = v & 255;
    }
    prev = out;
  }
  const data = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < width * height; i++, j += 4) {
    const s = i * channels;
    if (type === 6) {
      data[j] = pixels[s]!;
      data[j + 1] = pixels[s + 1]!;
      data[j + 2] = pixels[s + 2]!;
      data[j + 3] = pixels[s + 3]!;
    } else if (type === 2) {
      data[j] = pixels[s]!;
      data[j + 1] = pixels[s + 1]!;
      data[j + 2] = pixels[s + 2]!;
      data[j + 3] = 255;
    } else if (type === 3) {
      const k = pixels[s]!;
      data[j] = palette?.[k * 3] ?? 0;
      data[j + 1] = palette?.[k * 3 + 1] ?? 0;
      data[j + 2] = palette?.[k * 3 + 2] ?? 0;
      data[j + 3] = alpha && k < alpha.length ? alpha[k]! : 255;
    } else {
      const g = pixels[s]!;
      data[j] = g;
      data[j + 1] = g;
      data[j + 2] = g;
      data[j + 3] = type === 4 ? pixels[s + 1]! : 255;
    }
  }
  return { width, height, data };
}

// ---------- frames ----------

/** Grayscale, shrunk by a whole number so it is at most `maxWidth` wide. */
export function toGray(img: RgbaImage, t: number, maxWidth = MAX_ANALYSIS_WIDTH): GrayFrame {
  const scale = Math.max(1, Math.ceil(img.width / maxWidth));
  const w = Math.max(1, Math.floor(img.width / scale));
  const h = Math.max(1, Math.floor(img.height / scale));
  const px = new Uint8Array(w * h);
  const n = scale * scale;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let dy = 0; dy < scale; dy++) {
        let i = ((y * scale + dy) * img.width + x * scale) * 4;
        for (let dx = 0; dx < scale; dx++, i += 4) sum += (img.data[i]! * 77 + img.data[i + 1]! * 150 + img.data[i + 2]! * 29) >> 8;
      }
      px[y * w + x] = Math.round(sum / n);
    }
  }
  return { w, h, scale, px, t };
}

function half(f: { w: number; h: number; px: Uint8Array }): { w: number; h: number; px: Uint8Array } {
  const w = Math.max(1, f.w >> 1);
  const h = Math.max(1, f.h >> 1);
  const px = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * 2 * f.w + x * 2;
      px[y * w + x] = (f.px[i]! + f.px[i + 1]! + f.px[i + f.w]! + f.px[i + f.w + 1]!) >> 2;
    }
  }
  return { w, h, px };
}

/**
 * Mean absolute difference between a(x, y) and b(x + dx, y + dy) over where both exist,
 * leaving a margin so every shift in the search compares the same middle of the picture.
 */
function mad(a: { w: number; h: number; px: Uint8Array }, b: { px: Uint8Array }, dx: number, dy: number, margin: number, step: number): number {
  let sum = 0;
  let n = 0;
  for (let y = margin; y < a.h - margin; y += step) {
    const row = y * a.w;
    const rowB = (y + dy) * a.w + dx;
    for (let x = margin; x < a.w - margin; x += step) {
      const d = a.px[row + x]! - b.px[rowB + x]!;
      sum += d < 0 ? -d : d;
      n++;
    }
  }
  return n ? sum / n : 0;
}

/** How far b's picture is shifted from a's (analysis pixels), and how well each fits. */
export function estimateShift(a: GrayFrame, b: GrayFrame, maxShift = 24): { dx: number; dy: number; err0: number; err: number } {
  const levels: Array<[{ w: number; h: number; px: Uint8Array }, { w: number; h: number; px: Uint8Array }]> = [[a, b]];
  while (levels[levels.length - 1]![0].w > 200 && levels.length < 4) {
    const [x, y] = levels[levels.length - 1]!;
    levels.push([half(x), half(y)]);
  }
  let dx = 0;
  let dy = 0;
  for (let l = levels.length - 1; l >= 0; l--) {
    const [fa, fb] = levels[l]!;
    const radius = l === levels.length - 1 ? Math.max(1, Math.ceil(maxShift / 2 ** l)) : 1;
    const margin = Math.ceil(maxShift / 2 ** l) + 1;
    if (fa.w <= margin * 2 + 4 || fa.h <= margin * 2 + 4) continue;
    const step = l === 0 ? 2 : 1;
    let best = Infinity;
    let bx = dx;
    let by = dy;
    for (let sy = dy - radius; sy <= dy + radius; sy++) {
      for (let sx = dx - radius; sx <= dx + radius; sx++) {
        if (Math.abs(sx) > margin - 1 || Math.abs(sy) > margin - 1) continue;
        const e = mad(fa, fb, sx, sy, margin, step);
        // Prefer no shift on a tie: a still picture stays still.
        if (e < best - 1e-9 || (Math.abs(e - best) < 1e-9 && Math.abs(sx) + Math.abs(sy) < Math.abs(bx) + Math.abs(by))) {
          best = e;
          bx = sx;
          by = sy;
        }
      }
    }
    dx = bx;
    dy = by;
    if (l > 0) {
      dx *= 2;
      dy *= 2;
    }
  }
  const margin = maxShift + 1;
  const err0 = mad(a, b, 0, 0, margin, 2);
  const err = mad(a, b, dx, dy, margin, 2);
  return { dx, dy, err0, err };
}

/** A shift counts when it explains the change clearly better than no shift. */
function realShift(s: { dx: number; dy: number; err0: number; err: number }): boolean {
  return (s.dx !== 0 || s.dy !== 0) && s.err0 > 0.8 && s.err < s.err0 * 0.7;
}

/** The strongest repeat in a series: cycles per series length, or 0 when there is none. */
function dominantCycles(series: number[]): number {
  const n = series.length;
  if (n < 4) return 0;
  // Take out the straight-line trend, so a pan is not read as a slow wave.
  const mx = (n - 1) / 2;
  const my = series.reduce((s, v) => s + v, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (i - mx) * (series[i]! - my);
    den += (i - mx) ** 2;
  }
  const slope = den ? num / den : 0;
  const flat = series.map((v, i) => v - my - slope * (i - mx));
  const energy = flat.reduce((s, v) => s + v * v, 0);
  if (energy < 1e-6) return 0;
  let bestK = 0;
  let bestP = 0;
  for (let k = 1; k <= Math.floor(n / 2); k++) {
    let re = 0;
    let im = 0;
    for (let i = 0; i < n; i++) {
      re += flat[i]! * Math.cos((2 * Math.PI * k * i) / n);
      im -= flat[i]! * Math.sin((2 * Math.PI * k * i) / n);
    }
    const p = re * re + im * im;
    if (p > bestP) {
      bestP = p;
      bestK = k;
    }
  }
  // Only a clear peak: it holds a good part of the energy (Parseval: total = n·energy / 2 per side).
  return bestP / ((n * energy) / 2) > 0.25 ? bestK : 0;
}

function sign(v: number): number {
  return v > 0 ? 1 : v < 0 ? -1 : 0;
}

// ---------- analysis ----------

export function analyzeMotion(frames: GrayFrame[]): MotionReport {
  if (frames.length < 2) throw new Error("motion needs at least two frames");
  const first = frames[0]!;
  const { w, h, scale } = first;
  for (const f of frames) if (f.w !== w || f.h !== h) throw new Error("frames differ in size");
  const pairs = frames.length - 1;
  const seconds = Math.max((frames[frames.length - 1]!.t - first.t) / 1000, 0.001);
  const fps = pairs / seconds;

  // Camera: each frame against the first.
  const offsets: Array<{ x: number; y: number }> = [{ x: 0, y: 0 }];
  for (let k = 1; k < frames.length; k++) {
    const s = estimateShift(first, frames[k]!);
    offsets.push(realShift(s) ? { x: s.dx, y: s.dy } : { x: 0, y: 0 });
  }
  let movedPairs = 0;
  let reversals = 0;
  let lastX = 0;
  let lastY = 0;
  for (let k = 1; k < offsets.length; k++) {
    const mx = offsets[k]!.x - offsets[k - 1]!.x;
    const my = offsets[k]!.y - offsets[k - 1]!.y;
    if (mx === 0 && my === 0) continue;
    movedPairs++;
    if ((mx && lastX && sign(mx) !== sign(lastX)) || (my && lastY && sign(my) !== sign(lastY))) reversals++;
    if (mx) lastX = mx;
    if (my) lastY = my;
  }
  const maxX = Math.max(...offsets.map((o) => Math.abs(o.x))) * scale;
  const maxY = Math.max(...offsets.map((o) => Math.abs(o.y))) * scale;
  let kind: CameraKind = "still";
  let hz: number | undefined;
  let velocity: { x: number; y: number } | undefined;
  if (movedPairs > 0) {
    if (movedPairs >= 2 && reversals >= 1 && reversals * 4 >= movedPairs) {
      kind = "shake";
      const xs = offsets.map((o) => o.x);
      const ys = offsets.map((o) => o.y);
      const varOf = (s: number[]) => {
        const m = s.reduce((a, v) => a + v, 0) / s.length;
        return s.reduce((a, v) => a + (v - m) ** 2, 0);
      };
      const cycles = dominantCycles(varOf(xs) >= varOf(ys) ? xs : ys);
      // From the reversals when the series is too short or irregular for a clear peak.
      hz = cycles ? cycles / seconds : reversals / 2 / seconds;
    } else if (reversals === 0 && movedPairs >= 2) {
      kind = "pan";
      // Speed from a straight line through every frame's shift, not the last frame alone.
      const ts = frames.map((f) => (f.t - first.t) / 1000);
      const mt = ts.reduce((a, v) => a + v, 0) / ts.length;
      const fit = (vals: number[]) => {
        const mv = vals.reduce((a, v) => a + v, 0) / vals.length;
        let num = 0;
        let den = 0;
        ts.forEach((t, i) => {
          num += (t - mt) * (vals[i]! - mv);
          den += (t - mt) ** 2;
        });
        return den ? (num / den) * scale : 0;
      };
      velocity = { x: fit(offsets.map((o) => o.x)), y: fit(offsets.map((o) => o.y)) };
    } else {
      kind = "jumps";
    }
  }

  // Areas: pairs compared with the camera shift taken out.
  const cell = Math.max(8, Math.ceil(w / 40));
  const cols = Math.ceil(w / cell);
  const rows = Math.ceil(h / cell);
  const cellPairs = new Uint16Array(cols * rows);
  const cellChanged: Uint8Array[] = [];
  const heat = new Uint8Array(w * h);
  const changedPerCell = new Uint32Array(cols * rows);
  let flashes = 0;
  const centroids: Array<Map<number, { x: number; y: number; n: number }>> = [];
  for (let k = 1; k < frames.length; k++) {
    const a = frames[k - 1]!;
    const b = frames[k]!;
    const ox = offsets[k]!.x - offsets[k - 1]!.x;
    const oy = offsets[k]!.y - offsets[k - 1]!.y;
    changedPerCell.fill(0);
    const sums = new Map<number, { x: number; y: number; n: number }>();
    for (let y = 0; y < h; y++) {
      const by = y + oy;
      if (by < 0 || by >= h) continue;
      for (let x = 0; x < w; x++) {
        const bx = x + ox;
        if (bx < 0 || bx >= w) continue;
        const d = a.px[y * w + x]! - b.px[by * w + bx]!;
        if ((d < 0 ? -d : d) < CHANGE_LEVEL) continue;
        const c = Math.floor(y / cell) * cols + Math.floor(x / cell);
        changedPerCell[c]!++;
        if (heat[y * w + x]! < 255) heat[y * w + x]!++;
        const s = sums.get(c) ?? { x: 0, y: 0, n: 0 };
        s.x += x;
        s.y += y;
        s.n++;
        sums.set(c, s);
      }
    }
    const mask = new Uint8Array(cols * rows);
    let on = 0;
    for (let c = 0; c < mask.length; c++) {
      if (changedPerCell[c]! > cell * cell * 0.04) {
        mask[c] = 1;
        cellPairs[c]!++;
        on++;
      }
    }
    if (on > mask.length * 0.6 && ox === 0 && oy === 0) flashes++;
    cellChanged.push(mask);
    centroids.push(sums);
  }

  // Join neighbouring changed cells into areas.
  const label = new Int32Array(cols * rows).fill(-1);
  const groups: number[][] = [];
  for (let c = 0; c < label.length; c++) {
    if (!cellPairs[c] || label[c]! >= 0) continue;
    const id = groups.length;
    const members: number[] = [];
    const stack = [c];
    label[c] = id;
    while (stack.length) {
      const cur = stack.pop()!;
      members.push(cur);
      const cx = cur % cols;
      const cy = Math.floor(cur / cols);
      for (const [nx, ny] of [[cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]] as const) {
        if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
        const nc = ny * cols + nx;
        if (cellPairs[nc] && label[nc]! < 0) {
          label[nc] = id;
          stack.push(nc);
        }
      }
    }
    groups.push(members);
  }

  const areas: MotionArea[] = groups.map((members) => {
    const xs = members.map((c) => c % cols);
    const ys = members.map((c) => Math.floor(c / cols));
    const x0 = Math.min(...xs) * cell;
    const y0 = Math.min(...ys) * cell;
    const x1 = Math.min(w, (Math.max(...xs) + 1) * cell);
    const y1 = Math.min(h, (Math.max(...ys) + 1) * cell);
    const set = new Set(members);
    const series = cellChanged.map((mask) => (members.some((c) => mask[c]) ? 1 : 0));
    const changedPairs = series.reduce<number>((s, v) => s + v, 0);
    const area: MotionArea = { x: x0 * scale, y: y0 * scale, w: (x1 - x0) * scale, h: (y1 - y0) * scale, changedPairs, pattern: "changing" };
    // Where the change was in each pair: a moving thing drags its change along with it.
    const track: Array<{ x: number; y: number; t: number }> = [];
    centroids.forEach((sums, k) => {
      let sx = 0;
      let sy = 0;
      let n = 0;
      for (const [c, s] of sums) {
        if (!set.has(c)) continue;
        sx += s.x;
        sy += s.y;
        n += s.n;
      }
      if (n > 0 && series[k]) track.push({ x: sx / n, y: sy / n, t: (frames[k]!.t + frames[k + 1]!.t) / 2 });
    });
    // Does it come back to how it looked at first, after changing? (camera taken out)
    const looksAsFirst = (k: number): boolean => {
      const f = frames[k]!;
      const o = offsets[k]!;
      let same = 0;
      let all = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const bx = x + o.x;
          const by = y + o.y;
          if (bx < 0 || by < 0 || bx >= w || by >= h) continue;
          all++;
          const d = first.px[y * w + x]! - f.px[by * w + bx]!;
          if ((d < 0 ? -d : d) < CHANGE_LEVEL) same++;
        }
      }
      return all > 0 && same / all > 0.97;
    };
    // Its look frame by frame (1: differs from the first): the blink itself, for its rate.
    const states = frames.map((_, k) => (k === 0 || looksAsFirst(k) ? 0 : 1));
    let returns = false;
    let changedSoFar = 0;
    for (let k = 1; k < frames.length && !returns; k++) {
      changedSoFar += series[k - 1]!;
      if (changedSoFar >= 2 && !states[k]) returns = true;
    }
    if (changedPairs <= 2 && !returns) {
      area.pattern = "once";
      const k = series.indexOf(1);
      area.at = Math.round(frames[k + 1]!.t - first.t);
    } else if (changedPairs >= 3 && returns) {
      area.pattern = "back-and-forth";
      const cycles = dominantCycles(states);
      area.hz = cycles ? cycles / (seconds * (frames.length / pairs)) : undefined;
    } else if (track.length >= 3) {
      const a0 = track[0]!;
      const a1 = track[track.length - 1]!;
      const dt = (a1.t - a0.t) / 1000;
      const travel = Math.hypot(a1.x - a0.x, a1.y - a0.y);
      // Steady: most steps go the same way as the whole trip.
      let along = 0;
      for (let i = 1; i < track.length; i++) {
        const sx = track[i]!.x - track[i - 1]!.x;
        const sy = track[i]!.y - track[i - 1]!.y;
        if (sx * (a1.x - a0.x) + sy * (a1.y - a0.y) > 0) along++;
      }
      if (dt > 0 && travel >= 2 && along >= (track.length - 1) * 0.7) {
        area.pattern = "travelling";
        area.velocity = { x: ((a1.x - a0.x) * scale) / dt, y: ((a1.y - a0.y) * scale) / dt };
      }
    }
    return area;
  });
  // A shake leaves traces at edges (compression, a pixel of misfit) in its own rhythm: name them so.
  if (kind === "shake" && hz) {
    for (const a of areas) if (a.pattern === "back-and-forth" && a.hz && Math.abs(a.hz - hz) <= hz * 0.2) a.echo = true;
  }
  areas.sort((a, b) => Number(Boolean(a.echo)) - Number(Boolean(b.echo)) || b.changedPairs * b.w * b.h - a.changedPairs * a.w * a.h);

  let still = 0;
  for (let c = 0; c < cellPairs.length; c++) if (!cellPairs[c]) still++;
  return {
    frames: frames.length,
    seconds,
    fps,
    width: w * scale,
    height: h * scale,
    camera: {
      kind,
      maxX,
      maxY,
      movedPairs,
      pairs,
      reversals,
      hz,
      velocity,
      offsets: offsets.map((o) => ({ x: o.x * scale, y: o.y * scale })),
    },
    flashes,
    areas,
    stillPct: Math.round((still / cellPairs.length) * 100),
    heat: { w, h, scale, counts: heat, pairs },
  };
}

// ---------- words ----------

function round(v: number): number {
  return Math.round(v);
}

function direction(v: { x: number; y: number }): string {
  const parts: string[] = [];
  if (Math.abs(v.y) >= Math.abs(v.x) * 0.4 && round(v.y) !== 0) parts.push(v.y > 0 ? "down" : "up");
  if (Math.abs(v.x) >= Math.abs(v.y) * 0.4 && round(v.x) !== 0) parts.push(v.x > 0 ? "right" : "left");
  return parts.join("-") || "in place";
}

function rate(hz: number | undefined): string {
  if (!hz) return "";
  return hz >= 1 ? `, about ${hz < 3 ? hz.toFixed(1) : round(hz)} times a second` : `, about once every ${(1 / hz).toFixed(1)} s`;
}

/** The report in plain words: what moved, how, how much — for a model, or a failing spec. */
export function describeMotion(r: MotionReport, opts: { maxAreas?: number } = {}): string {
  const lines: string[] = [];
  lines.push(`Watched ${r.seconds.toFixed(1)} s: ${r.frames} frames (about ${round(r.fps)} a second), page ${r.width}×${r.height}.`);
  const c = r.camera;
  const fast = c.kind === "shake" && c.reversals >= c.pairs * 0.8 ? " It turns back almost every frame, so it may be faster than these frames can show." : "";
  if (c.kind === "shake") {
    lines.push(
      `WHOLE SCREEN SHAKES: the picture jumps back and forth by up to ${c.maxX} px sideways and ${c.maxY} px up-down, ` +
        `in ${c.movedPairs} of ${c.pairs} frame pairs (${c.reversals} turns${rate(c.hz)}).${fast} If nothing should move the view now, this is a bug.`,
    );
  } else if (c.kind === "pan") {
    lines.push(`Whole screen moves steadily ${direction(c.velocity!)} (about ${round(Math.hypot(c.velocity!.x, c.velocity!.y))} px/s, ${Math.max(c.maxX, c.maxY)} px in all) — a scroll or a camera following something.`);
  } else if (c.kind === "jumps") {
    lines.push(`Whole screen jumped ${c.movedPairs === 1 ? "once" : `${c.movedPairs} times`} (up to ${c.maxX} px sideways, ${c.maxY} px up-down) without going back and forth.`);
  } else {
    lines.push("Whole screen: does not shift.");
  }
  if (r.flashes) lines.push(`FLASHES: in ${r.flashes} of ${c.pairs} frame pairs most of the screen changed at once without moving (a flash, or the whole picture redrawn differently).`);
  const echoes = r.areas.filter((a) => a.echo);
  const shown = r.areas.filter((a) => !a.echo).slice(0, opts.maxAreas ?? 6);
  if (shown.length === 0 && echoes.length) {
    lines.push(`With the shake taken out, nothing else moves: ${echoes.length} thin area(s) change in the shake's own rhythm — what the shake leaves at edges, not motion of their own.`);
  } else if (shown.length === 0) {
    lines.push(c.kind === "still" ? "Nothing changed: the screen is completely still." : "With the view's movement taken out, nothing else changed.");
  } else {
    lines.push(`Areas that changed${c.kind !== "still" ? " (the view's movement taken out)" : ""} — x,y w×h in page pixels:`);
    shown.forEach((a, i) => {
      const where = `${a.x},${a.y} ${a.w}×${a.h}`;
      const how =
        a.pattern === "once"
          ? `changed once, at ${(a.at! / 1000).toFixed(2)} s`
          : a.pattern === "back-and-forth"
            ? `changes back and forth and returns to how it was — a loop, blink or flicker${rate(a.hz)}`
            : a.pattern === "travelling"
              ? `something moves ${direction(a.velocity!)}, about ${round(Math.hypot(a.velocity!.x, a.velocity!.y))} px/s`
              : "keeps changing";
      lines.push(`  ${i + 1}. ${where} — ${how} (changed in ${a.changedPairs} of ${c.pairs} pairs)`);
    });
    const more = r.areas.length - shown.length - echoes.length;
    if (more > 0) lines.push(`  …and ${more} smaller area(s).`);
    if (echoes.length) lines.push(`  (${echoes.length} more thin area(s) change in the shake's own rhythm — what the shake leaves at edges, not motion of their own.)`);
  }
  lines.push(`${r.stillPct}% of the screen never changed.`);
  return lines.join("\n");
}
