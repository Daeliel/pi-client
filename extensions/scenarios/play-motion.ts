import * as fs from "node:fs";
import * as path from "node:path";
import { analyzeMotion, decodePng, describeMotion, toGray, type MotionReport, type RgbaImage } from "../shared/motion-core";
import { frameSheet, motionMap } from "../shared/motion-images";
import type { WatchRequest } from "./play";

/**
 * Motion for play: every step's quick burst is checked for shaking and flashes (forced — the
 * model does not have to think of it), and a step with `watch` gets the full report and pictures.
 */

export const WATCH_DEFAULT: WatchRequest = { ms: 1000, frames: 20 };

/** The watch the model asked for, kept in sane bounds. */
export function watchRequest(raw: { ms?: number; frames?: number } | undefined): WatchRequest | undefined {
  if (!raw) return undefined;
  const ms = Math.round(Math.min(5000, Math.max(200, raw.ms ?? WATCH_DEFAULT.ms)));
  const frames = Math.round(Math.min(40, Math.max(3, raw.frames ?? WATCH_DEFAULT.frames)));
  return { ms, frames };
}

function load(frames: Array<{ file: string; t: number }>): { rgba: RgbaImage[]; report: MotionReport } | null {
  const rgba: RgbaImage[] = [];
  const times: number[] = [];
  for (const f of frames) {
    try {
      rgba.push(decodePng(fs.readFileSync(f.file)));
      times.push(f.t);
    } catch {
      /* a frame that did not land is left out */
    }
  }
  if (rgba.length < 2) return null;
  try {
    return { rgba, report: analyzeMotion(rgba.map((img, i) => toGray(img, times[i]!))) };
  } catch {
    return null;
  }
}

/** After an ordinary step: a warning when the whole screen shook or flashed, else "". */
export function quickMotionNote(frames: Array<{ file: string; t: number }> | undefined): string {
  if (!frames || frames.length < 2) return "";
  const got = load(frames);
  if (!got) return "";
  const { report: r } = got;
  const gap = `${frames.length} frames ${(r.seconds / Math.max(1, r.frames - 1)).toFixed(1)} s apart, taken after the step`;
  const notes: string[] = [];
  if (r.camera.kind === "shake") {
    notes.push(
      `MOTION WARNING: the whole screen moved back and forth between ${gap} (up to ${r.camera.maxX} px sideways, ${r.camera.maxY} px up-down) — it looks like shaking. ` +
        "If nothing should be moving the view now, that is a bug. Measure it: play with watch {} (no actions) gives the full report.",
    );
  }
  if (r.flashes > 0) {
    notes.push(`MOTION WARNING: most of the screen changed at once between ${gap} without moving — a flash or a flickering redraw. Measure it: play with watch {}.`);
  }
  return notes.join("\n");
}

/** A watched step: the report in words, and the two pictures written beside the frames. */
export function watchReport(frames: Array<{ file: string; t: number }> | undefined, outDir: string, step: number): { text: string; images: string[] } {
  if (!frames || frames.length < 2) return { text: "MOTION: no frames came back from the watch.", images: [] };
  const got = load(frames);
  if (!got) return { text: "MOTION: the frames could not be read.", images: [] };
  const { rgba, report } = got;
  const map = path.join(outDir, `motion-${step}-map.png`);
  const sheet = path.join(outDir, `motion-${step}-frames.png`);
  const images: string[] = [];
  try {
    fs.writeFileSync(map, motionMap(report, toGray(rgba[0]!, 0)));
    fs.writeFileSync(sheet, frameSheet(rgba));
    images.push(map, sheet);
  } catch {
    /* the words still stand without the pictures */
  }
  const text = [
    "MOTION (measured from the frames, not guessed):",
    describeMotion(report),
    images.length
      ? "Picture 1 — what changed: the first frame dimmed; every pixel that changed is lit, brighter and yellower the more often it changed; blue boxes are the areas listed. " +
        "A shaking screen lights up every edge. Picture 2 — the frames in order, left to right, top to bottom."
      : "",
    "To keep it from coming back, a spec can measure the same way: helpers/motion.ts has expectNoShake(page), expectStill(page) and watchMotion(page) — play_save_spec writes the watch into the spec.",
  ]
    .filter(Boolean)
    .join("\n");
  return { text, images };
}
