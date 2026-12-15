import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, getCapabilities, hyperlink, Image, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { emitApp, emitMode } from "../shared/app-events";
import { wordCompletions } from "../shared/completions";
import { runCommand, shellQuote } from "../shared/run-command";
import { setSimple, simpleOn } from "../shared/simple";
import { syncOwnedTools } from "../shared/tool-activation";
import { FFMPEG_MISSING, runFfmpeg } from "../shared/video";
import { loadConfig as loadScenariosConfig } from "../scenarios/config";
import { ensurePlaywrightProjectDeps, ensureWebScaffold } from "../scenarios/engine";
import { resolvePlaywrightCli } from "../scenarios/playwright-cli";
import {
  DEMO_SPEC_NAME,
  DEMO_SPEC_TEMPLATE,
  fileUrl,
  imageMime,
  keepCopy,
  loadSimpleConfig,
  MAX_DEMO_ACTIONS,
  mediaKind,
  mentionsShowing,
  mp4Args,
  posterArgs,
  saveSimpleDefault,
  screenArgs,
  showDir,
  showName,
  SIMPLE_PROMPT,
  validateDemo,
  type DemoAction,
} from "./media";
import { someoneThere } from "../shared/attended";
import { setStatusPart } from "../shared/status-line";

/**
 * show — pictures and recordings for the person.
 *
 *   show_user      puts screenshots and recordings in the chat (inline where the terminal
 *                  draws images, a link everywhere) and on the app channel. The model does
 *                  not get the pictures back: it already saw them, or chose them.
 *   record_demo    records a web page used step by step (Playwright, video on, a visible
 *                  pointer, captions) — to show the person, or to check with watch_video.
 *   record_screen  records an app window (Windows) or the whole screen (asked first).
 *   /simple        short, plain replies that show instead of explain.
 */

const SHOW_ENTRY = "pi-client.show";
const STATE_ENTRY = "pi-client-simple";
const TOOLS = ["show_user", "record_demo", "record_screen"] as const;

interface ShownItem {
  path: string;
  kind: "image" | "video";
  poster?: string;
}
interface ShowData {
  caption: string;
  items: ShownItem[];
}

interface Recording {
  child: ChildProcess;
  out: string;
  title: string;
  started: number;
  maxSeconds: number;
  stderr: string;
  done: Promise<number | null>;
}

export default function (pi: ExtensionAPI) {
  let wanted = false;
  let recording: Recording | null = null;

  const sync = () => syncOwnedTools(pi, TOOLS, wanted || simpleOn() ? TOOLS : []);

  function setStatus(ctx: ExtensionContext) {
    if (ctx.hasUI) setStatusPart(ctx.ui, "simple", simpleOn() ? "simple" : undefined);
  }

  function turn(ctx: ExtensionContext, on: boolean) {
    setSimple(on);
    pi.appendEntry(STATE_ENTRY, { on });
    setStatus(ctx);
    sync();
    emitMode(pi, ctx);
  }

  pi.on("session_start", async (_event, ctx) => {
    wanted = false;
    let restored: boolean | null = null;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === STATE_ENTRY) restored = Boolean((entry.data as { on?: boolean } | undefined)?.on);
    }
    setSimple(restored ?? loadSimpleConfig(ctx.cwd).defaultOn);
    setStatus(ctx);
    sync();
  });

  pi.on("input", async (event) => {
    if (!wanted && mentionsShowing(event.text)) wanted = true;
    sync();
  });

  pi.on("before_agent_start", async (event) => {
    if (!simpleOn()) return;
    return { systemPrompt: `${event.systemPrompt}\n\n${SIMPLE_PROMPT}` };
  });

  pi.on("session_shutdown", async () => {
    if (recording) {
      recording.child.kill();
      recording = null;
    }
  });

  pi.registerCommand("simple", {
    description: "Simple mode: short, plain replies that show pictures and recordings instead of code. /simple on|off · /simple default on|off [all]",
    getArgumentCompletions: wordCompletions({
      on: { description: "short, plain replies with pictures and recordings" },
      off: { description: "back to normal replies" },
      default: { description: "start new sessions in simple mode, or not (add 'all' for every project)", next: { on: "this project (add 'all' for every project)", off: "this project (add 'all' for every project)" } },
    }),
    handler: async (args, ctx) => {
      const words = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (words[0] === "default" && (words[1] === "on" || words[1] === "off")) {
        const on = words[1] === "on";
        const file = saveSimpleDefault(ctx.cwd, words[2] === "all" ? "all" : "project", on);
        ctx.ui.notify(`New sessions ${on ? "start" : "no longer start"} in simple mode${words[2] === "all" ? " in every project" : " in this project"} (${file}).`, "info");
        return;
      }
      const on = words[0] === "on" ? true : words[0] === "off" ? false : !simpleOn();
      turn(ctx, on);
      ctx.ui.notify(
        on
          ? "Simple mode on: short, plain replies, with pictures and recordings instead of code. /simple off to leave it."
          : "Simple mode off.",
        "info",
      );
    },
  });

  // ---------- showing ----------

  pi.registerEntryRenderer<ShowData>(SHOW_ENTRY, (entry, _options, theme) => {
    const data = entry.data;
    if (!data?.items?.length) return undefined;
    const box = new Container();
    box.addChild(new Spacer(1));
    if (data.caption) box.addChild(new Text(theme.fg("accent", data.caption), 1, 0));
    const links = getCapabilities().hyperlinks;
    const link = (p: string) => (links ? hyperlink(p, fileUrl(p)) : p);
    for (const item of data.items) {
      const picture = item.kind === "image" ? item.path : item.poster;
      if (picture) {
        const b64 = readBase64(picture);
        if (b64) {
          box.addChild(new Image(b64, imageMime(picture), { fallbackColor: (s) => theme.fg("muted", s) }, { maxWidthCells: 80, maxHeightCells: 24, filename: path.basename(picture) }));
        }
      }
      const label = item.kind === "video" ? "▶ Recording: " : "Picture: ";
      const there = fs.existsSync(item.path);
      box.addChild(new Text(theme.fg("muted", `${label}${there ? link(item.path) : `${item.path} (no longer there)`}`), 1, 0));
    }
    return box;
  });

  /** Put pictures and recordings in front of the person: the chat, and the app channel. */
  async function show(ctx: ExtensionContext, caption: string, items: ShownItem[]) {
    pi.appendEntry(SHOW_ENTRY, { caption, items } satisfies ShowData);
    emitApp(pi, ctx, { kind: "show", say: caption, files: items });
  }

  async function poster(video: string): Promise<string | undefined> {
    const out = video.replace(/\.[^.]+$/, ".poster.png");
    const r = await runFfmpeg(posterArgs(video, out));
    return r.code === 0 && fs.existsSync(out) ? out : undefined;
  }

  pi.registerTool({
    name: "show_user",
    label: "Show the person",
    description:
      "Show the person pictures or recordings in the chat: screenshots you took, or videos from record_demo / record_screen. " +
      "Give one plain sentence about what they are looking at. Copies are kept in .pi/show. The pictures are not sent back to you.",
    promptSnippet: "Show the person a screenshot or recording",
    parameters: Type.Object({
      caption: Type.String({ description: "One plain sentence: what they are looking at." }),
      files: Type.Optional(Type.Array(Type.String(), { description: "Image or video files (absolute, or relative to the project)." })),
      last_screenshot: Type.Optional(Type.Boolean({ description: "Show the last screenshot a tool gave you in this conversation (when it was not saved to a file)." })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const items: ShownItem[] = [];
      const problems: string[] = [];
      const label = params.caption.split(/[.:—]/)[0] ?? "";
      for (const f of params.files ?? []) {
        const abs = path.resolve(ctx.cwd, f);
        const kind = mediaKind(abs);
        if (!kind) problems.push(`${f}: not a picture or video file`);
        else if (!fs.existsSync(abs)) problems.push(`${f}: no such file`);
        else {
          const kept = keepCopy(ctx.cwd, abs, label);
          items.push(kind === "video" ? { path: kept, kind, poster: await poster(kept) } : { path: kept, kind });
        }
      }
      if (params.last_screenshot) {
        const shot = lastImage(ctx);
        if (!shot) problems.push("no screenshot in this conversation to show (only pictures a tool returned count; save one to a file and pass it in files)");
        else {
          const out = path.join(showDir(ctx.cwd), showName(label, shot.mimeType === "image/jpeg" ? ".jpg" : ".png"));
          fs.writeFileSync(out, Buffer.from(shot.data, "base64"));
          items.push({ path: out, kind: "image" });
        }
      }
      if (items.length === 0) {
        return { content: [{ type: "text", text: `Nothing shown. ${problems.join("; ") || "Give files or last_screenshot."}` }], details: {}, isError: true };
      }
      await show(ctx, params.caption, items);
      const lines = [`Shown to the person: ${params.caption}`, ...items.map((i) => `  ${i.kind}: ${i.path}`)];
      if (problems.length) lines.push(`Not shown: ${problems.join("; ")}`);
      return { content: [{ type: "text", text: lines.join("\n") }], details: { items } };
    },
  });

  // ---------- web demos ----------

  pi.registerTool({
    name: "record_demo",
    label: "Record a demo",
    description:
      "Record a video of the web app being used, step by step: the same actions as play (click, move, drag, press, hold, type, wheel, wait, goto), " +
      "plus caption (text on screen for a moment). Runs at a pace a person can follow, with a visible pointer, in the project's Playwright browser. " +
      "Use it to show the person how a feature works, or to check it yourself with watch_video. It is shown to the person unless show is false.",
    promptSnippet: "Record a video of the web app being used (demo)",
    promptGuidelines: [
      "Find the steps first (play), then record them in one go — a failed step ends the recording there.",
      "Add caption actions to say what is happening, in plain words, for the person watching.",
    ],
    parameters: Type.Object({
      title: Type.String({ description: "What the demo shows, in plain words — also its file name." }),
      actions: Type.Array(Type.Any(), { description: `Up to ${MAX_DEMO_ACTIONS} actions in order: play's actions, or { do: "caption", text, ms? }.` }),
      url: Type.Optional(Type.String({ description: "Where to start (default: the app's start page)." })),
      pace_ms: Type.Optional(Type.Number({ description: "Pause after each action (default 600)." })),
      show: Type.Optional(Type.Boolean({ description: "Show it to the person when done (default true)." })),
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const actions = params.actions as DemoAction[];
      const problem = validateDemo(actions);
      if (problem) return { content: [{ type: "text", text: `record_demo: ${problem}` }], details: {}, isError: true };
      const config = loadScenariosConfig(ctx.cwd);
      ensureWebScaffold(ctx.cwd, config, [{ id: "demo", title: "demo", steps: "-", testFile: `${config.scenariosDir}/demo`, kind: "web" }]);
      const note = await ensurePlaywrightProjectDeps(ctx.cwd, config, ctx);
      if (note && !note.startsWith("installed")) return { content: [{ type: "text", text: `record_demo needs Playwright: ${note}` }], details: {}, isError: true };

      const specRel = path.posix.join(config.scenariosDir.replace(/\\/g, "/"), DEMO_SPEC_NAME);
      fs.mkdirSync(path.dirname(path.join(ctx.cwd, specRel)), { recursive: true });
      fs.writeFileSync(path.join(ctx.cwd, specRel), DEMO_SPEC_TEMPLATE, "utf8");
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-demo-"));
      try {
        const job = path.join(temp, "job.json");
        const done = path.join(temp, "done.json");
        const pace = Math.min(Math.max(params.pace_ms ?? 600, 0), 5000);
        fs.writeFileSync(job, JSON.stringify({ url: params.url ?? config.qaShot.urlPath ?? "/", actions, pace, dir: path.join(temp, "video"), done }));
        const waits = actions.reduce((t, a) => t + ("ms" in a && typeof a.ms === "number" ? a.ms : 0), 0);
        const timeoutMs = Math.max(config.timeoutMs, 60_000) + waits + actions.length * (pace + 4000);
        onUpdate?.({ content: [{ type: "text", text: `Recording ${actions.length} steps…` }], details: {} });
        const pw = await resolvePlaywrightCli(ctx.cwd);
        const cmd = `${pw} test ${shellQuote(specRel)} --config ${shellQuote(config.playwrightConfig)} --workers 1 --retries 0 --reporter line`;
        const run = await runCommand(cmd, { cwd: ctx.cwd, timeoutMs, signal, env: { ...process.env, PI_DEMO_FILE: job }, maxOutputBytes: 200_000 });
        const result = fs.existsSync(done) ? (JSON.parse(fs.readFileSync(done, "utf8")) as { video: string | null; error?: string }) : null;
        if (!result?.video || !fs.existsSync(result.video)) {
          const why = run.aborted ? "stopped" : run.timedOut ? `timed out after ${Math.round(timeoutMs / 1000)} s` : "no video came out";
          return { content: [{ type: "text", text: `record_demo: ${why}.\n${run.out.trim().slice(-2000)}` }], details: {}, isError: true };
        }
        const out = await keepVideo(ctx.cwd, result.video, params.title);
        const pic = await poster(out);
        if (params.show !== false) await show(ctx, params.title, [{ path: out, kind: "video", poster: pic }]);
        const lines = [
          `Recorded: ${out}${params.show !== false ? " (shown to the person)" : ""}`,
          result.error ? `It stopped early — this step failed: ${result.error}. The recording ends there.` : `All ${actions.length} steps ran.`,
          "To check what it shows: watch_video with this path.",
        ];
        return { content: [{ type: "text", text: lines.join("\n") }], details: { path: out, poster: pic, error: result.error } };
      } finally {
        fs.rmSync(temp, { recursive: true, force: true });
      }
    },
  });

  // ---------- app windows and the screen ----------

  pi.registerTool({
    name: "record_screen",
    label: "Record the screen",
    description:
      "Record an app window (Windows: by its title — action windows lists them) or the whole screen, while you or the person use it. " +
      "start, then do the steps (launch the app, play, click), then stop. Recording the whole screen asks the person first. " +
      "The video is shown to the person on stop unless show is false; check it yourself with watch_video.",
    promptSnippet: "Record an app window or the screen (start / stop)",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("start"), Type.Literal("stop"), Type.Literal("windows")]),
      window: Type.Optional(Type.String({ description: "start: the window's exact title (Windows only)." })),
      screen: Type.Optional(Type.Boolean({ description: "start: the whole screen instead (the person is asked first)." })),
      title: Type.Optional(Type.String({ description: "start: what the recording shows, in plain words." })),
      max_seconds: Type.Optional(Type.Number({ description: "start: it ends by itself after this long (default 60, at most 300)." })),
      show: Type.Optional(Type.Boolean({ description: "stop: show it to the person (default true)." })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], details: {}, isError });
      if (params.action === "windows") {
        if (process.platform !== "win32") return text("Listing windows works on Windows only; elsewhere record the whole screen (screen: true).");
        const r = await runCommand(`powershell -NoProfile -Command "Get-Process | Where-Object { $_.MainWindowTitle } | ForEach-Object { $_.MainWindowTitle }"`, { cwd: ctx.cwd, timeoutMs: 15_000 });
        const titles = r.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        return text(titles.length ? `Windows open now:\n${titles.map((t) => `- ${t}`).join("\n")}` : "No windows with a title found.");
      }

      if (params.action === "start") {
        if (recording) return text(`Already recording "${recording.title}" — stop it first.`, true);
        if (!params.window && !params.screen) return text("Give window (its title) or screen: true.", true);
        const target = params.window ? { window: params.window } : { screen: true as const };
        if ("screen" in target) {
          if (!someoneThere(ctx)) return text("Recording the whole screen needs the person's OK, and nobody is here to ask (autopilot or no UI). Record one window instead.", true);
          const ok = await ctx.ui.confirm(
            "Record your whole screen?",
            "Pi wants to record everything on your screen — other windows too — while it shows something. The video stays on this computer (in the project's .pi/show folder).",
          );
          if (!ok) return text("The person said no to recording the whole screen. Record one window, or show screenshots instead.", true);
        }
        const title = params.title?.trim() || params.window || "screen";
        const maxSeconds = Math.min(Math.max(params.max_seconds ?? 60, 2), 300);
        const out = path.join(showDir(ctx.cwd), showName(title, ".mp4"));
        const args = screenArgs(target, maxSeconds, out);
        if ("error" in args) return text(args.error, true);
        const child = spawn("ffmpeg", ["-hide_banner", ...args.args], { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
        const rec: Recording = {
          child, out, title, started: Date.now(), maxSeconds, stderr: "",
          done: new Promise((resolve) => {
            child.on("error", () => resolve(null));
            child.on("close", (code) => resolve(code));
          }),
        };
        child.stderr?.on("data", (d: Buffer) => {
          rec.stderr = (rec.stderr + d.toString()).slice(-8000);
        });
        // A wrong window title or a missing ffmpeg ends it at once.
        const early = await Promise.race([rec.done.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 1500))]);
        if (early) {
          if (/ENOENT|not recognized/i.test(rec.stderr) || child.pid === undefined) return text(FFMPEG_MISSING, true);
          const hint = /Can't find window/i.test(rec.stderr) ? " No window has that exact title — use action windows to see the titles." : "";
          return text(`Recording did not start.${hint}\n${rec.stderr.trim().split("\n").slice(-4).join("\n")}`, true);
        }
        recording = rec;
        return text(`Recording "${title}" (ends by itself after ${maxSeconds} s). Do the steps now, then call record_screen with action stop.`);
      }

      // stop
      const rec = recording;
      if (!rec) return text("Nothing is being recorded.", true);
      recording = null;
      try {
        rec.child.stdin?.write("q");
        rec.child.stdin?.end();
      } catch {
        /* already ended by max_seconds */
      }
      const ended = await Promise.race([rec.done.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 15_000))]);
      if (!ended) rec.child.kill();
      if (!fs.existsSync(rec.out) || fs.statSync(rec.out).size === 0) {
        return text(`The recording came out empty.\n${rec.stderr.trim().split("\n").slice(-4).join("\n")}`, true);
      }
      const seconds = Math.round((Date.now() - rec.started) / 1000);
      const pic = await poster(rec.out);
      if (params.show !== false) await show(ctx, rec.title, [{ path: rec.out, kind: "video", poster: pic }]);
      const capped = seconds > rec.maxSeconds ? ` It reached its ${rec.maxSeconds} s limit before stop.` : "";
      return {
        content: [{ type: "text", text: `Recorded ${Math.min(seconds, rec.maxSeconds)} s: ${rec.out}${params.show !== false ? " (shown to the person)" : ""}.${capped}\nTo check what it shows: watch_video with this path.` }],
        details: { path: rec.out, poster: pic },
      };
    },
  });
}

/** The recording as an mp4 in the show folder (webm kept when ffmpeg is missing). */
async function keepVideo(cwd: string, video: string, title: string): Promise<string> {
  const out = path.join(showDir(cwd), showName(title, ".mp4"));
  const r = await runFfmpeg(mp4Args(video, out));
  if (r.code === 0 && fs.existsSync(out)) return out;
  const webm = out.replace(/\.mp4$/, path.extname(video));
  fs.copyFileSync(video, webm);
  return webm;
}

const pictures = new Map<string, { mtime: number; b64: string }>();

function readBase64(file: string): string | null {
  try {
    const mtime = fs.statSync(file).mtimeMs;
    const hit = pictures.get(file);
    if (hit && hit.mtime === mtime) return hit.b64;
    const b64 = fs.readFileSync(file).toString("base64");
    if (pictures.size > 50) pictures.clear();
    pictures.set(file, { mtime, b64 });
    return b64;
  } catch {
    return null;
  }
}

/** The newest picture a tool returned in this conversation. */
function lastImage(ctx: ExtensionContext): { data: string; mimeType: string } | null {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i] as { type?: string; message?: { role?: string; content?: unknown } };
    if (e.type !== "message" || e.message?.role !== "toolResult" || !Array.isArray(e.message.content)) continue;
    for (let j = e.message.content.length - 1; j >= 0; j--) {
      const c = e.message.content[j] as { type?: string; data?: string; mimeType?: string };
      if (c?.type === "image" && typeof c.data === "string") return { data: c.data, mimeType: c.mimeType ?? "image/png" };
    }
  }
  return null;
}
