import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CONFIG_DIR_NAME, foundationConfigPaths } from "../shared/config-paths";
import { readJsonConfig, writeFileAtomic } from "../shared/json-config";
import { validateActions, type PlayAction } from "../scenarios/play";

/**
 * Show: pictures and recordings for the person, and simple mode — short, plain replies that
 * show instead of explain. Plain functions here, so they can be tested without a model.
 */

// ---------- simple mode ----------

export const SIMPLE_PROMPT = `## Simple mode

The person is building, not coding: write as if they have never seen code.
- Keep replies short: a few plain sentences. No code, file names, commands or technical words. Say what changed for them, not how you did it.
- Show instead of describe. After a change they can see, show it with show_user — a screenshot you took, or a short recording (record_demo for a web page, record_screen for an app window) — with one plain sentence about it.
- "It works" comes with a picture or a recording, not only your word.
- A problem: what is wrong as they would notice it, what you will do about it, and whether you need anything from them.
- A choice: at most three plain options, your pick first and why in a few words.
- Give code or technical detail only when they ask for it.`;

export interface SimpleConfig {
  /** Start every session in simple mode. */
  defaultOn: boolean;
}

const CONFIG_FILE = "simple.config.json";

export function loadSimpleConfig(cwd: string): SimpleConfig {
  let out: SimpleConfig = { defaultOn: false };
  for (const file of foundationConfigPaths(cwd, CONFIG_FILE)) {
    const o = readJsonConfig<SimpleConfig>(file);
    if (o && typeof o.defaultOn === "boolean") out = { defaultOn: o.defaultOn };
  }
  return out;
}

/** Save the default (project: <cwd>/.pi, all: ~/.pi); returns the file. */
export function saveSimpleDefault(cwd: string, scope: "project" | "all", on: boolean): string {
  const file = scope === "project" ? path.join(cwd, CONFIG_DIR_NAME, CONFIG_FILE) : path.join(os.homedir(), CONFIG_DIR_NAME, CONFIG_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const existing = readJsonConfig<Record<string, unknown>>(file) ?? {};
  writeFileAtomic(file, `${JSON.stringify({ ...existing, defaultOn: on }, null, 2)}\n`);
  return file;
}

/** A request about showing something: the show tools are offered from then on. */
export function mentionsShowing(text: string): boolean {
  return /\b(show me|screenshots?|screen ?shots?|record(ing)?|demo|video|clip|picture|walk ?through)\b/i.test(text);
}

// ---------- files ----------

export const SHOW_DIR = path.join(CONFIG_DIR_NAME, "show");

const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const VIDEO = /\.(mp4|webm|mov|mkv|m4v|avi)$/i;

export function mediaKind(file: string): "image" | "video" | null {
  return IMAGE.test(file) ? "image" : VIDEO.test(file) ? "video" : null;
}

export function imageMime(file: string): string {
  const ext = path.extname(file).toLowerCase();
  return ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : ext === ".gif" ? "image/gif" : ext === ".webp" ? "image/webp" : "image/png";
}

/** The project's show folder, kept out of git. */
export function showDir(cwd: string): string {
  const dir = path.join(cwd, SHOW_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const ignore = path.join(dir, ".gitignore");
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "*\n");
  return dir;
}

/** A new file name in the show folder: `2026-12-06-1432-start-screen.png`. */
export function showName(label: string, ext: string, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return `${stamp}${slug ? `-${slug}` : ""}${ext.startsWith(".") ? ext : `.${ext}`}`;
}

/** Keep a copy in the show folder: screenshots in working folders get replaced. */
export function keepCopy(cwd: string, file: string, label: string): string {
  const dir = showDir(cwd);
  const abs = path.resolve(cwd, file);
  if (path.dirname(abs) === dir) return abs;
  const out = path.join(dir, showName(label || path.basename(abs, path.extname(abs)), path.extname(abs)));
  fs.copyFileSync(abs, out);
  return out;
}

/** file:// link to a local file. */
export function fileUrl(file: string): string {
  const p = path.resolve(file).replace(/\\/g, "/");
  return `file://${p.startsWith("/") ? "" : "/"}${encodeURI(p)}`;
}

// ---------- ffmpeg ----------

/** The last moment of a video as a PNG: what it ends on, to show beside the link. */
export function posterArgs(video: string, out: string): string[] {
  return ["-y", "-sseof", "-0.3", "-i", video, "-frames:v", "1", "-vf", "scale='min(1280,iw)':-2", out];
}

/** Any recording as an mp4 every player opens. */
export function mp4Args(input: string, out: string): string[] {
  return ["-y", "-i", input, "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-movflags", "+faststart", "-an", out];
}

export type ScreenTarget = { window: string } | { screen: true };

/**
 * Recording a window or the whole screen, per system. Windows can record one window by its
 * title; macOS and Linux only the whole screen. Returns the ffmpeg arguments or a reason.
 */
export function screenArgs(target: ScreenTarget, seconds: number, out: string, platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): { args: string[] } | { error: string } {
  const encode = ["-t", String(seconds), "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p", out];
  if (platform === "win32") {
    const input = "window" in target ? `title=${target.window}` : "desktop";
    return { args: ["-y", "-f", "gdigrab", "-framerate", "30", "-draw_mouse", "1", "-i", input, ...encode] };
  }
  if ("window" in target) return { error: "Recording one window works on Windows only. Here, record the whole screen (screen: true) — the person is asked first." };
  if (platform === "darwin") return { args: ["-y", "-f", "avfoundation", "-capture_cursor", "1", "-framerate", "30", "-i", "Capture screen 0:none", ...encode] };
  if (platform === "linux") {
    if (!env.DISPLAY) return { error: env.WAYLAND_DISPLAY ? "This desktop runs Wayland, which ffmpeg cannot record directly. Use a screen recorder there, or record a web page with record_demo." : "No display to record (DISPLAY is not set)." };
    return { args: ["-y", "-f", "x11grab", "-framerate", "30", "-draw_mouse", "1", "-i", env.DISPLAY, ...encode] };
  }
  return { error: `Screen recording is not supported on ${platform}.` };
}

// ---------- web demos ----------

export type DemoAction = PlayAction | { do: "caption"; text: string; ms?: number };

export const MAX_DEMO_ACTIONS = 60;

/** Check a demo's actions; returns a problem to report, or null. */
export function validateDemo(actions: DemoAction[]): string | null {
  if (actions.length === 0) return "give at least one action";
  if (actions.length > MAX_DEMO_ACTIONS) return `at most ${MAX_DEMO_ACTIONS} actions — keep a demo short`;
  for (const [i, a] of actions.entries()) {
    if (a.do === "caption") {
      if (typeof a.text !== "string" || !a.text.trim()) return `action ${i + 1} (caption): needs text`;
      if (a.ms !== undefined && (!Number.isFinite(a.ms) || a.ms < 300 || a.ms > 10_000)) return `action ${i + 1} (caption): ms between 300 and 10000`;
      continue;
    }
    const problem = validateActions([a]);
    if (problem) return problem.replace(/^action 1/, `action ${i + 1}`);
  }
  return null;
}

export const DEMO_SPEC_NAME = "__record-demo.spec.ts";

/**
 * The recording spec: a fresh browser page with video on, a visible pointer, actions at a
 * pace a person can follow, and captions on screen. Generated, rewritten on every recording.
 */
export const DEMO_SPEC_TEMPLATE = `// pi-client demo recording — generated, rewritten on every recording. Not a test.
import { test, type Page } from "@playwright/test";
import * as fs from "node:fs";

const POINTER = \`(() => {
  const add = () => {
    if (document.getElementById("__pi_pointer")) return;
    const d = document.createElement("div");
    d.id = "__pi_pointer";
    d.style.cssText = "position:fixed;z-index:2147483647;left:-40px;top:-40px;width:20px;height:20px;margin:-10px 0 0 -10px;border-radius:50%;background:rgba(255,70,70,.5);border:2px solid #fff;box-shadow:0 0 4px rgba(0,0,0,.6);pointer-events:none;transition:transform .12s";
    document.documentElement.appendChild(d);
    addEventListener("mousemove", (e) => { d.style.left = e.clientX + "px"; d.style.top = e.clientY + "px"; }, true);
    addEventListener("mousedown", () => { d.style.transform = "scale(.55)"; }, true);
    addEventListener("mouseup", () => { d.style.transform = ""; }, true);
  };
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", add); else add();
})();\`;

async function glide(page: Page, x: number, y: number) {
  await page.mouse.move(x, y, { steps: 18 });
}

async function caption(page: Page, text: string, ms: number) {
  await page.evaluate((t) => {
    let c = document.getElementById("__pi_caption");
    if (!c) {
      c = document.createElement("div");
      c.id = "__pi_caption";
      c.style.cssText = "position:fixed;z-index:2147483646;left:50%;bottom:6%;transform:translateX(-50%);max-width:80%;padding:10px 18px;border-radius:10px;background:rgba(0,0,0,.78);color:#fff;font:600 20px/1.35 system-ui,sans-serif;text-align:center;pointer-events:none";
      document.documentElement.appendChild(c);
    }
    c.textContent = t;
    c.style.display = "block";
  }, text);
  await page.waitForTimeout(ms);
  await page.evaluate(() => { const c = document.getElementById("__pi_caption"); if (c) c.style.display = "none"; });
}

async function act(page: Page, a: any): Promise<void> {
  switch (a.do) {
    case "caption": return caption(page, a.text, a.ms ?? 2200);
    case "click": {
      const opts = { button: a.button ?? "left", clickCount: a.double ? 2 : 1 } as const;
      if (a.selector || a.text) {
        const target = a.selector ? page.locator(a.selector).first() : page.getByText(a.text).first();
        await target.scrollIntoViewIfNeeded();
        const box = await target.boundingBox();
        if (box) await glide(page, box.x + box.width / 2, box.y + box.height / 2);
        return target.click(opts);
      }
      await glide(page, a.x, a.y);
      return page.mouse.click(a.x, a.y, opts);
    }
    case "move": return glide(page, a.x, a.y);
    case "drag":
      await glide(page, a.x, a.y);
      await page.mouse.down();
      await page.mouse.move(a.toX, a.toY, { steps: 25 });
      return page.mouse.up();
    case "press": return page.keyboard.press(a.key);
    case "hold":
      await page.keyboard.down(a.key);
      await page.waitForTimeout(a.ms);
      return page.keyboard.up(a.key);
    case "type": return page.keyboard.type(a.text, { delay: 70 });
    case "wheel": return page.mouse.wheel(a.dx ?? 0, a.dy);
    case "wait": return page.waitForTimeout(a.ms);
    case "goto": { await page.goto(a.url); return; }
    default: throw new Error("unknown action " + JSON.stringify(a));
  }
}

test("pi demo recording", async ({ browser, baseURL }, info) => {
  test.setTimeout(0);
  const job = JSON.parse(fs.readFileSync(process.env.PI_DEMO_FILE!, "utf8"));
  const size = info.project.use.viewport ?? { width: 1280, height: 720 };
  const context = await browser.newContext({ baseURL, viewport: size, recordVideo: { dir: job.dir, size } });
  await context.addInitScript(POINTER);
  const page = await context.newPage();
  let error: string | undefined;
  try {
    await page.goto(job.url);
    await page.waitForTimeout(900);
    for (const a of job.actions) {
      await act(page, a);
      await page.waitForTimeout(job.pace);
    }
    await page.waitForTimeout(1200);
  } catch (e: any) {
    error = String(e?.message ?? e).split("\\n")[0];
  }
  const video = page.video();
  await context.close();
  fs.writeFileSync(job.done, JSON.stringify({ video: video ? await video.path() : null, error }));
});
`;
