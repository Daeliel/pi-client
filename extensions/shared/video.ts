import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { foundationConfigPaths } from "./config-paths";
import { readJsonConfig } from "./json-config";

/**
 * watch_video: a local video goes to a model that can watch it. Pi's own requests carry
 * text and images only, so the video is sent here, as a `video_url` part in an
 * OpenAI-style chat request (vLLM and SGLang read those). A model or server that cannot
 * take video gets frames from it as images instead.
 */

export type VideoSendMode = "auto" | "video" | "frames";

export interface VideoConfig {
  enabled: boolean;
  /** "provider/modelId". Empty = the session model. */
  model: string;
  /**
   * auto: the video itself to an OpenAI-style server, frames when it refuses the video
   * (or the provider speaks another API). video: the video only. frames: frames only.
   */
  send: VideoSendMode;
  maxTokens: number;
  /** Largest request the server takes, in bytes. Base64 makes the video a third bigger. */
  maxRequestBytes: number;
  /** How long to wait for the answer. A little over the server's own limit, so its error arrives. */
  timeoutSec: number;
  /** Frames sent when the video goes as images. */
  frames: number;
}

export const DEFAULT_VIDEO_CONFIG: VideoConfig = {
  enabled: true,
  model: "",
  send: "auto",
  maxTokens: 2048,
  maxRequestBytes: 32 * 1024 * 1024,
  timeoutSec: 620,
  frames: 16,
};

export function loadVideoConfig(cwd: string): VideoConfig {
  let cfg: VideoConfig = { ...DEFAULT_VIDEO_CONFIG };
  for (const file of foundationConfigPaths(cwd, "video.config.json")) {
    const layer = readJsonConfig<VideoConfig>(file);
    if (layer) cfg = { ...cfg, ...layer };
  }
  const num = (v: unknown, min: number, fallback: number) => (typeof v === "number" && Number.isFinite(v) && v >= min ? v : fallback);
  cfg.maxTokens = num(cfg.maxTokens, 16, DEFAULT_VIDEO_CONFIG.maxTokens);
  cfg.maxRequestBytes = num(cfg.maxRequestBytes, 1024 * 1024, DEFAULT_VIDEO_CONFIG.maxRequestBytes);
  cfg.timeoutSec = num(cfg.timeoutSec, 10, DEFAULT_VIDEO_CONFIG.timeoutSec);
  cfg.frames = Math.round(num(cfg.frames, 1, DEFAULT_VIDEO_CONFIG.frames));
  if (!["auto", "video", "frames"].includes(cfg.send)) cfg.send = "auto";
  return cfg;
}

/** Room left for the prompt and JSON around the video. */
const REQUEST_OVERHEAD = 256 * 1024;

/** Largest video file that still fits one request once base64 makes it a third bigger. */
export function rawVideoBudget(maxRequestBytes: number): number {
  return Math.floor(((maxRequestBytes - REQUEST_OVERHEAD) * 3) / 4);
}

const MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mpeg": "video/mpeg",
  ".mpg": "video/mpeg",
};

export const VIDEO_FILE = /\.(mp4|m4v|mov|webm|mkv|avi|mpe?g)\b/i;

export function videoMime(file: string): string {
  return MIME[path.extname(file).toLowerCase()] ?? "video/mp4";
}

/** A request mentions a video: the tool is offered from then on. */
/** Words about movement on screen: then measuring motion in a recording may help. */
export function mentionsMotion(text: string): boolean {
  return /\b(shak(e|es|ing|y)|jitter\w*|flicker\w*|stutter\w*|wobbl\w*|vibrat\w*|flash(es|ing)?|blink\w*|animat\w*|moving|movement|motion)\b/i.test(text);
}

/** `count` PNG frames at a steady rate from `start`, for motion analysis (PNG: JPEG noise reads as change). */
export function motionFrameArgs(input: string, outDir: string, opts: { start?: number; seconds: number; fps: number; maxWidth: number }): string[] {
  return [
    "-y",
    ...(opts.start ? ["-ss", String(opts.start)] : []),
    "-i", input,
    "-t", String(opts.seconds),
    "-vf", `fps=${opts.fps},scale='min(${opts.maxWidth},iw)':-2`,
    path.join(outDir, "m_%03d.png"),
  ];
}

export function mentionsVideo(text: string): boolean {
  return VIDEO_FILE.test(text) || /\b(videos?|clips?|recordings?|screen ?casts?|footage)\b/i.test(text);
}

/** Error text from a server, without any base64 it echoed back (a whole video can come back in it). */
export function stripBase64(text: string): string {
  return text
    .replace(/data:[\w.+-]+\/[\w.+-]+;base64,[A-Za-z0-9+/=]+/g, "[base64 data removed]")
    .replace(/[A-Za-z0-9+/]{200,}={0,2}/g, "[base64 data removed]");
}

/** The server's own words for an error: `error.message` of an OpenAI-style error, else the body. */
export function serverError(status: number, body: string): string {
  let message = "";
  try {
    const json = JSON.parse(body) as { error?: { message?: unknown } | string; message?: unknown; detail?: unknown };
    const e = json.error;
    message = typeof e === "string" ? e : typeof e?.message === "string" ? e.message : typeof json.message === "string" ? json.message : typeof json.detail === "string" ? json.detail : "";
  } catch {
    /* not JSON */
  }
  const text = stripBase64(message || body.trim() || "(no message)");
  return `HTTP ${status}: ${text.length > 2000 ? `${text.slice(0, 2000)}…` : text}`;
}

/** The answer text of an OpenAI-style chat completion, its thinking left out. */
export function answerText(json: unknown): string {
  const msg = (json as { choices?: Array<{ message?: { content?: unknown } }> })?.choices?.[0]?.message;
  const content = msg?.content;
  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("")
      : "";
  return text.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/^[\s\S]*?<\/think>/, "").trim();
}

/** Whether `/models` of the server lists the model. undefined: the list did not say (unreadable). */
export function listsModel(json: unknown, id: string): { listed: boolean; served: string[] } | undefined {
  const data = (json as { data?: unknown })?.data;
  if (!Array.isArray(data)) return undefined;
  const served = data.map((m) => (m as { id?: unknown })?.id).filter((x): x is string => typeof x === "string");
  return { listed: served.includes(id), served };
}

export function mb(bytes: number): string {
  return bytes < 1048576 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

/** A frame's time: tenths of a second while frames are close together. */
export function frameTime(sec: number, step: number): string {
  if (step >= 2) return clock(sec);
  const m = Math.floor(sec / 60);
  const s = (sec - m * 60).toFixed(1).padStart(4, "0");
  return `${m}:${s}`;
}

export function clock(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** "Duration: 00:01:02.34" from ffmpeg's report on a file. */
export function parseDuration(ffmpegStderr: string): number | undefined {
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(ffmpegStderr);
  if (!m) return undefined;
  const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return sec > 0 ? sec : undefined;
}

/** How many seconds of a shrunk clip fit the budget, with a tenth to spare. */
export function secondsThatFit(duration: number, size: number, budget: number): number {
  return Math.max(1, Math.floor((duration * budget * 0.9) / size));
}

// ---------- ffmpeg ----------

export interface RunResult {
  code: number | null;
  stderr: string;
  missing?: boolean;
}

export function runFfmpeg(args: string[], signal?: AbortSignal): Promise<RunResult> {
  return new Promise((resolve) => {
    let stderr = "";
    let child;
    try {
      child = spawn("ffmpeg", ["-hide_banner", ...args], { windowsHide: true, signal, stdio: ["ignore", "ignore", "pipe"] });
    } catch {
      resolve({ code: null, stderr: "", missing: true });
      return;
    }
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString();
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    });
    child.on("error", (e: NodeJS.ErrnoException) => resolve({ code: null, stderr: e.message, missing: e.code === "ENOENT" }));
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

export const FFMPEG_MISSING =
  "ffmpeg is needed for this and is not installed (or not on PATH). Install it — Windows: winget install ffmpeg · macOS: brew install ffmpeg · Linux: your package manager — then try again.";

export async function probeDuration(file: string, signal?: AbortSignal): Promise<{ duration?: number; missing?: boolean }> {
  const r = await runFfmpeg(["-i", file], signal);
  return r.missing ? { missing: true } : { duration: parseDuration(r.stderr) };
}

/** Same picture at most 1280 wide, 2 frames a second, no sound. Optional start and length. */
export function shrinkArgs(input: string, output: string, opts: { start?: number; seconds?: number }): string[] {
  return [
    "-y",
    ...(opts.start ? ["-ss", String(opts.start)] : []),
    "-i", input,
    ...(opts.seconds ? ["-t", String(opts.seconds)] : []),
    "-vf", "scale='min(1280,iw)':-2,fps=2",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-pix_fmt", "yuv420p",
    "-an",
    output,
  ];
}

/** `count` frames spread over the clip, as JPEG files `frame_001.jpg`… */
export function frameArgs(input: string, outDir: string, opts: { start?: number; seconds: number; count: number }): string[] {
  const rate = opts.count / Math.max(opts.seconds, 0.1);
  return [
    "-y",
    ...(opts.start ? ["-ss", String(opts.start)] : []),
    "-i", input,
    "-t", String(opts.seconds),
    "-vf", `fps=${rate.toFixed(4)},scale='min(1024,iw)':-2`,
    "-frames:v", String(opts.count),
    "-q:v", "4",
    path.join(outDir, "frame_%03d.jpg"),
  ];
}

/** A temp folder that is removed however the tool ends. */
export function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-video-"));
}

export function removeTempDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* a leftover temp folder is not worth failing the answer for */
  }
}
