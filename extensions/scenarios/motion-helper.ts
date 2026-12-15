import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * helpers/motion.ts for a project's Playwright specs: the very same analysis play uses
 * (shared/motion-core.ts, copied in), plus a few calls for a spec. Its version line is a hash
 * of the content, so a project's copy is rewritten whenever the analysis changes.
 */

const CORE = fileURLToPath(new URL("../shared/motion-core.ts", import.meta.url));

const WRAPPERS = `
// ---------- for specs ----------

/** Take \`frames\` screenshots over \`ms\` (default 20 over 1 s) — a burst, as play's watch does. */
export async function captureFrames(page: Page, opts: { ms?: number; frames?: number } = {}): Promise<GrayFrame[]> {
  const ms = opts.ms ?? 1000;
  const count = Math.max(2, Math.round(opts.frames ?? 20));
  const every = ms / (count - 1);
  const t0 = Date.now();
  const shots: Array<{ buf: Buffer; t: number }> = [];
  for (let k = 0; k < count; k++) {
    const wait = t0 + k * every - Date.now();
    if (wait > 0) await page.waitForTimeout(wait);
    const t = Date.now() - t0;
    shots.push({ buf: await page.screenshot(), t });
  }
  return shots.map((s) => toGray(decodePng(s.buf), s.t));
}

/** Watch the page and measure what moves: describeMotion(report) says it in words. */
export async function watchMotion(page: Page, opts: { ms?: number; frames?: number } = {}): Promise<MotionReport> {
  return analyzeMotion(await captureFrames(page, opts));
}

/** Fails when the whole screen shakes back and forth (or flashes) while watched. */
export async function expectNoShake(page: Page, opts: { ms?: number; frames?: number } = {}): Promise<MotionReport> {
  const report = await watchMotion(page, opts);
  if (report.camera.kind === "shake" || report.flashes > 0) throw new Error("The screen should not shake or flash here.\\n" + describeMotion(report));
  return report;
}

/**
 * Fails unless the screen stays still while watched: the view does not move, and at most
 * \`maxChangedPct\` of it changes (default 0; allow a little for a blinking cursor or an animation).
 */
export async function expectStill(page: Page, opts: { ms?: number; frames?: number; maxChangedPct?: number } = {}): Promise<MotionReport> {
  const report = await watchMotion(page, opts);
  const changed = 100 - report.stillPct;
  if (report.camera.kind !== "still" || report.flashes > 0 || changed > (opts.maxChangedPct ?? 0)) {
    throw new Error(\`The screen should stay still here (at most \${opts.maxChangedPct ?? 0}% changing); \${changed}% changed.\\n\` + describeMotion(report));
  }
  return report;
}
`;

/** The helper file's content: version line, the analysis, the spec calls. */
export function motionHelperSource(): string {
  const core = fs.readFileSync(CORE, "utf8");
  const body = `${core}\n${WRAPPERS}`;
  const version = `pi-client-motion-${createHash("sha256").update(body).digest("hex").slice(0, 10)}`;
  return `// ${version} — auto-managed by pi-client; do not remove the version line.
// Measures motion from a burst of screenshots: shake, flashes, what moves where and how fast.
// In a spec: await expectNoShake(page); await expectStill(page, { maxChangedPct: 2 });
//            const m = await watchMotion(page); expect(m.camera.kind, describeMotion(m)).toBe("still");
import type { Page } from "@playwright/test";
${body}`;
}

/** Write or refresh helpers/motion.ts; true when it was written. */
export function ensureMotionHelper(cwd: string, scenariosDir: string): boolean {
  const abs = path.join(cwd, scenariosDir, "helpers", "motion.ts");
  const source = motionHelperSource();
  const version = /pi-client-motion-[0-9a-f]+/.exec(source)![0];
  if (fs.existsSync(abs) && fs.readFileSync(abs, "utf8").includes(version)) return false;
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, source, "utf8");
  return true;
}
