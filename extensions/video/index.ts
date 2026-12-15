import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { answerBudget, completeVision, type AnyModel } from "../shared/model-complete";
import { syncOwnedTools } from "../shared/tool-activation";
import { loadVisionRelayConfig, pickRelayModel, sessionSeesImages, whereServed } from "../shared/vision-relay";
import type { VisionImageContent } from "../scenarios/vision";
import { analyzeMotion, decodePng, describeMotion, MAX_ANALYSIS_WIDTH, toGray } from "../shared/motion-core";
import { frameSheet, motionMap } from "../shared/motion-images";
import {
  answerText,
  clock,
  FFMPEG_MISSING,
  frameArgs,
  frameTime,
  listsModel,
  loadVideoConfig,
  makeTempDir,
  mb,
  mentionsMotion,
  mentionsVideo,
  motionFrameArgs,
  probeDuration,
  rawVideoBudget,
  removeTempDir,
  runFfmpeg,
  secondsThatFit,
  serverError,
  shrinkArgs,
  stripBase64,
  videoMime,
  type VideoConfig,
} from "../shared/video";

const TOOL = "watch_video";
const MOTION_TOOL = "analyze_motion";
const TOOLS = [TOOL, MOTION_TOOL] as const;

const FRAMES_SYSTEM = `You are shown frames taken in order from one video, each labelled with its time.
Answer the question about the video from what the frames show. Say when something may have happened between frames and cannot be seen.`;

class Stop extends Error {}

type Progress = (text: string) => void;

interface Clip {
  file: string;
  mime: string;
  bytes: number;
  notes: string[];
}

export default function (pi: ExtensionAPI) {
  // Offered once a request mentions a video: one more tool in every prompt costs a small
  // model accuracy when it has nothing to do with the task.
  let wanted = false;
  // Measuring motion needs no video model, only ffmpeg: offered for a video, or for talk of
  // shaking, flicker, animation — a recording (record_screen, record_demo) is then the way to look.
  let motionWanted = false;
  const sync = (ctx: ExtensionContext) =>
    syncOwnedTools(pi, TOOLS, [...(wanted && loadVideoConfig(ctx.cwd).enabled ? [TOOL] : []), ...(wanted || motionWanted ? [MOTION_TOOL] : [])]);
  pi.on("session_start", async (_event, ctx) => {
    wanted = false;
    motionWanted = false;
    sync(ctx);
  });
  pi.on("input", async (event, ctx) => {
    if (!wanted && mentionsVideo(event.text)) wanted = true;
    if (!motionWanted && mentionsMotion(event.text)) motionWanted = true;
    sync(ctx);
  });

  pi.registerTool({
    name: MOTION_TOOL,
    label: "Analyze Motion",
    description:
      "Measure motion in a video file (a recording from record_screen or record_demo, or any video): whether the whole picture shakes back and forth, pans or flashes, " +
      "which areas change, how (once, back and forth, travelling) and how fast. Frames are compared pixel by pixel — the answer is measured, not guessed — " +
      "with a map of what changed. Use it for shaking, flicker, stutter, animation speed: things a still picture cannot show. Needs ffmpeg.",
    promptSnippet: "Measure shake, flicker and movement in a video",
    parameters: Type.Object({
      path: Type.String({ description: "The video file (absolute, or relative to the project)." }),
      start: Type.Optional(Type.Number({ description: "Start at this second (default 0)." })),
      seconds: Type.Optional(Type.Number({ description: "How many seconds to measure (default 2, at most 10)." })),
      fps: Type.Optional(Type.Number({ description: "Frames a second to compare (default 15, at most 30). Higher catches faster shaking." })),
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const file = path.resolve(ctx.cwd, params.path);
      if (!fs.existsSync(file)) throw new Error(`No video at ${params.path}.`);
      const seconds = Math.min(10, Math.max(0.2, params.seconds ?? 2));
      const fps = Math.round(Math.min(30, Math.max(2, params.fps ?? 15)));
      onUpdate?.({ content: [{ type: "text", text: `Taking ${Math.round(seconds * fps)} frames to compare…` }], details: {} });
      const temp = makeTempDir();
      try {
        const r = await runFfmpeg(motionFrameArgs(file, temp, { start: params.start, seconds, fps, maxWidth: MAX_ANALYSIS_WIDTH }), signal);
        if (r.missing) throw new Error(FFMPEG_MISSING);
        if (r.code !== 0) throw new Error(`ffmpeg could not take frames from the video: ${r.stderr.trim().split("\n").slice(-3).join(" ")}`);
        const files = fs.readdirSync(temp).filter((f) => f.endsWith(".png")).sort();
        if (files.length < 2) throw new Error("The video gave fewer than two frames there — check start and seconds.");
        const rgba = files.map((f) => decodePng(fs.readFileSync(path.join(temp, f))));
        const report = analyzeMotion(rgba.map((img, i) => toGray(img, (i * 1000) / fps)));
        // The pictures stay in the project, so the person can look at them too.
        const out = path.join(ctx.cwd, ".pi", "motion");
        fs.mkdirSync(out, { recursive: true });
        const stem = `${path.basename(file).replace(/\.[^.]+$/, "").replace(/[^\w-]+/g, "-")}-${Math.round((params.start ?? 0) * 10)}`;
        const mapFile = path.join(out, `${stem}-map.png`);
        const sheetFile = path.join(out, `${stem}-frames.png`);
        const map = motionMap(report, toGray(rgba[0]!, 0));
        const sheet = frameSheet(rgba);
        fs.writeFileSync(mapFile, map);
        fs.writeFileSync(sheetFile, sheet);
        const rel = (p: string) => path.relative(ctx.cwd, p).replace(/\\/g, "/");
        const text = [
          `MOTION in ${params.path}, from ${(params.start ?? 0).toFixed(1)} s (measured from ${files.length} frames, not guessed):`,
          describeMotion(report),
          `Pictures: ${rel(mapFile)} — what changed (first frame dimmed, changed pixels lit, brighter and yellower the more often; blue boxes are the areas listed); ` +
            `${rel(sheetFile)} — frames in order, left to right, top to bottom.`,
          "A recording's own frame rate limits what it shows: shaking faster than the recording's frames cannot be measured from it.",
        ].join("\n");
        const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [{ type: "text", text }];
        if (sessionSeesImages(ctx)) {
          content.push({ type: "image", data: Buffer.from(map).toString("base64"), mimeType: "image/png" });
          content.push({ type: "image", data: Buffer.from(sheet).toString("base64"), mimeType: "image/png" });
        }
        return { content, details: { camera: report.camera.kind, flashes: report.flashes, areas: report.areas.length } };
      } finally {
        removeTempDir(temp);
      }
    },
  });

  pi.registerTool({
    name: TOOL,
    label: "Watch Video",
    description:
      "Ask a model that can watch video about a local video file (mp4, mov, webm, mkv…). Returns its answer as text. " +
      "Big videos are shrunk, and cut when still too big — the answer says which part was watched; call again with `start` for the rest. " +
      "The answer is another model's account of the video: report it as that, do not claim you watched it.",
    parameters: Type.Object({
      path: Type.String({ description: "The video file (absolute, or relative to the project)." }),
      prompt: Type.String({ description: "What to ask about the video." }),
      start: Type.Optional(Type.Number({ description: "Start at this second (default 0)." })),
      seconds: Type.Optional(Type.Number({ description: "Watch only this many seconds." })),
      max_tokens: Type.Optional(Type.Number({ description: "Longest answer, in tokens (default 2048)." })),
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const config = loadVideoConfig(ctx.cwd);
      const progress: Progress = (text) => onUpdate?.({ content: [{ type: "text", text }], details: {} });
      const temp = makeTempDir();
      try {
        const text = await watch(ctx, config, params, temp, progress, signal);
        return { content: [{ type: "text", text }], details: {} };
      } catch (e) {
        if (e instanceof Stop) throw e;
        throw new Error(stripBase64(e instanceof Error ? e.message : String(e)));
      } finally {
        removeTempDir(temp);
      }
    },
  });
}

/** Also used by the plan's moment check to look at a recording of a moment. */
export async function watch(
  ctx: ExtensionContext,
  config: VideoConfig,
  params: { path: string; prompt: string; start?: number; seconds?: number; max_tokens?: number },
  temp: string,
  progress: Progress,
  signal: AbortSignal | undefined,
): Promise<string> {
  if (!config.enabled) throw new Stop("watch_video is off (video.config.json, enabled: false).");
  const file = path.resolve(ctx.cwd, params.path);
  let size: number;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) throw new Error();
    size = st.size;
  } catch {
    throw new Stop(`No video file at ${file}.`);
  }
  const start = params.start && params.start > 0 ? params.start : undefined;
  const seconds = params.seconds && params.seconds > 0 ? params.seconds : undefined;

  const model = await pickModel(ctx, config);
  const spec = `${model.provider}/${model.id}`;
  const where = whereServed(model.baseUrl);
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  if (!auth.ok) throw new Stop(`${spec}: ${auth.error}`);
  const baseUrl = (auth.baseUrl ?? model.baseUrl ?? "").replace(/\/+$/, "");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(auth.apiKey ? { Authorization: `Bearer ${auth.apiKey}` } : {}),
    ...((auth.headers as Record<string, string> | undefined) ?? {}),
  };
  const openai = model.api === "openai-completions" && baseUrl !== "";
  if (config.send === "video" && !openai) {
    throw new Stop(`${spec} does not take an OpenAI-style request, so the video cannot be sent as video. Set "send": "auto" or "frames" in video.config.json.`);
  }
  const maxTokens = Math.max(16, Math.round(params.max_tokens ?? config.maxTokens));
  const wait = AbortSignal.timeout(config.timeoutSec * 1000);
  const both = signal ? AbortSignal.any([signal, wait]) : wait;
  const timedOut = () => wait.aborted && !signal?.aborted;

  // A server can answer every request with whatever model it has loaded, whatever the
  // request names. Sent to the wrong model, a video fails with an unclear error.
  if (openai) {
    progress(`Checking that ${model.id} is loaded…`);
    await checkLoaded(baseUrl, headers, model, spec, signal);
  }

  const footer = (sent: string, notes: string[]) =>
    [``, `— ${spec} (${where}) answered · sent: ${sent}`, ...notes.map((n) => `  ${n}`)].join("\n");

  let refused = "";
  if (openai && config.send !== "frames") {
    const clip = await prepareClip(file, size, { start, seconds }, rawVideoBudget(config.maxRequestBytes), temp, progress, signal);
    progress(`Sending ${mb(clip.bytes)} of video to ${spec}…`);
    const body = JSON.stringify({
      model: model.id,
      messages: [{
        role: "user",
        content: [
          { type: "video_url", video_url: { url: `data:${clip.mime};base64,${fs.readFileSync(clip.file).toString("base64")}` } },
          { type: "text", text: params.prompt },
        ],
      }],
      max_tokens: answerBudget(model, maxTokens),
      stream: false,
      ...fixedTemplateKwargs(model),
    });
    let res: Response;
    try {
      res = await fetch(`${baseUrl}/chat/completions`, { method: "POST", headers, body, signal: both });
    } catch (e) {
      if (timedOut()) throw new Stop(`No answer from ${spec} after ${config.timeoutSec} s (sent ${mb(clip.bytes)} of video). Try a shorter part (seconds) or a smaller clip.`);
      if (signal?.aborted) throw new Stop("Stopped.");
      throw new Stop(`Could not reach ${spec} at ${baseUrl}: ${e instanceof Error ? e.message : String(e)}`);
    }
    const raw = await res.text().catch(() => "");
    if (res.ok) {
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        throw new Stop(`${spec} answered with something that is not JSON: ${stripBase64(raw.slice(0, 500))}`);
      }
      const answer = answerText(json);
      if (!answer) throw new Stop(`${spec} returned no answer text (it may have run out of room thinking — try a larger max_tokens). Sent ${mb(clip.bytes)} of video.`);
      return answer + footer(`video, ${mb(clip.bytes)}`, clip.notes);
    }
    const error = serverError(res.status, raw);
    if (config.send === "video") throw new Stop(`${spec} refused the video (${mb(clip.bytes)} sent). ${error}`);
    refused = `${spec} refused the video (${mb(clip.bytes)} sent) — ${error}. Sent frames instead.`;
  }

  // Frames as images: any model that can see images, on any provider.
  if (!model.input?.includes("image")) {
    throw new Stop(`${refused ? `${refused.replace(/ Sent frames instead\.$/, "")}\n` : ""}${spec} cannot see images, so frames cannot go to it either. Set "model" in video.config.json to a model that can watch video or see images.`);
  }
  const frames = await extractFrames(file, { start, seconds }, config.frames, temp, progress, signal);
  progress(`Sending ${frames.images.length} frames to ${spec}…`);
  const prompt = `${frames.labels}\n\n${params.prompt}`;
  const result = await completeVision(ctx, model, FRAMES_SYSTEM, prompt, frames.images, { signal: both, maxTokens });
  if (!result.ok) {
    if (timedOut()) throw new Stop(`No answer from ${spec} after ${config.timeoutSec} s (${frames.images.length} frames). Try fewer frames or a shorter part.`);
    throw new Stop(`${refused ? `${refused}\n` : ""}${spec} could not answer from the frames: ${stripBase64(result.error ?? "no answer")}`);
  }
  const notes = [...(refused ? [refused] : []), ...frames.notes];
  return result.text.trim() + footer(`${frames.images.length} frames (${frames.span})`, notes);
}

async function pickModel(ctx: ExtensionContext, config: VideoConfig): Promise<AnyModel> {
  const spec = config.model.trim();
  if (!spec) {
    if (!ctx.model) throw new Stop('No model in use. Pick one, or set "model": "<provider>/<model>" in video.config.json.');
    if (sessionSeesImages(ctx)) return ctx.model;
    // A text-only session hands the video to the model that reads images for it (its server's eyes first).
    const picked = await pickRelayModel(ctx, loadVisionRelayConfig(ctx.cwd).relayModel);
    if (picked.model) return picked.model;
    throw new Stop(`${ctx.model.provider}/${ctx.model.id} cannot see images, and ${picked.reason}. Set "model" in video.config.json to a model that can watch video or see images.`);
  }
  const slash = spec.indexOf("/");
  const model = slash > 0 ? ctx.modelRegistry.find(spec.slice(0, slash), spec.slice(slash + 1)) : undefined;
  if (!model) throw new Stop(`The video model in video.config.json (${spec}) is not in your model list. Use "<provider>/<model>" as /model shows it.`);
  return model;
}

/** The model's fixed chat_template_kwargs (such as an eyes row's enable_thinking: false); values pi works out per request are left out. */
function fixedTemplateKwargs(model: AnyModel): { chat_template_kwargs?: Record<string, unknown> } {
  const compat = (model as { compat?: { thinkingFormat?: string; chatTemplateKwargs?: Record<string, unknown> } }).compat;
  if (compat?.thinkingFormat !== "chat-template" || !compat.chatTemplateKwargs) return {};
  const fixed = Object.fromEntries(Object.entries(compat.chatTemplateKwargs).filter(([, v]) => typeof v !== "object" || v === null));
  return Object.keys(fixed).length ? { chat_template_kwargs: fixed } : {};
}

/** Stop before sending when the server says the model is not the one it serves. */
async function checkLoaded(baseUrl: string, headers: Record<string, string>, model: AnyModel, spec: string, signal: AbortSignal | undefined) {
  let res: Response;
  try {
    const s = AbortSignal.timeout(15_000);
    res = await fetch(`${baseUrl}/models`, { headers, signal: signal ? AbortSignal.any([signal, s]) : s });
  } catch (e) {
    if (signal?.aborted) throw new Stop("Stopped.");
    throw new Stop(`Could not reach ${spec} at ${baseUrl}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok) return; // some APIs do not list models; the request itself will tell
  const listed = listsModel(await res.json().catch(() => null), model.id);
  if (!listed || listed.listed || listed.served.length === 0) return;
  const name = model.name && model.name !== model.id ? model.name : model.id;
  throw new Stop(
    `${name} is not loaded on ${model.provider} (it serves ${listed.served.slice(0, 5).join(", ")}${listed.served.length > 5 ? ", …" : ""}). Load it there first, then try again.`,
  );
}

/** The video as sent: the file itself when it fits, else shrunk, else shrunk and cut. Never trimmed silently. */
async function prepareClip(
  file: string,
  size: number,
  part: { start?: number; seconds?: number },
  budget: number,
  temp: string,
  progress: Progress,
  signal: AbortSignal | undefined,
): Promise<Clip> {
  if (size <= budget && !part.start && !part.seconds) return { file, mime: videoMime(file), bytes: size, notes: [] };

  const out = path.join(temp, "clip.mp4");
  progress(size > budget ? `The video is ${mb(size)}, over the ${mb(budget)} that fits one request — shrinking it…` : "Cutting the part to watch…");
  const encode = async (seconds?: number) => {
    const r = await runFfmpeg(shrinkArgs(file, out, { start: part.start, seconds }), signal);
    if (r.missing) throw new Stop(FFMPEG_MISSING);
    if (r.code !== 0) throw new Stop(`ffmpeg could not read or shrink the video: ${r.stderr.trim().split("\n").slice(-3).join(" ")}`);
    return fs.statSync(out).size;
  };
  let bytes = await encode(part.seconds);
  const notes = [`Shrunk from ${mb(size)}: at most 1280 px wide, 2 frames a second, sound removed.`];
  const first = part.start ?? 0;
  if (bytes > budget) {
    const length = part.seconds ?? (await probeDuration(out, signal)).duration;
    if (!length) throw new Stop(`Even shrunk, the video is ${mb(bytes)} (over ${mb(budget)}), and its length could not be read to cut it. Ask for a part with start and seconds.`);
    const fit = secondsThatFit(length, bytes, budget);
    progress(`Still ${mb(bytes)} — keeping ${clock(first)}–${clock(first + fit)}…`);
    bytes = await encode(fit);
    const total = (await probeDuration(file, signal)).duration;
    notes.push(
      `Too long for one request: only ${clock(first)}–${clock(first + fit)} was watched${total ? ` of ${clock(total)}` : ""}. Call again with start: ${Math.floor(first + fit)} for the next part.`,
    );
    if (bytes > budget) throw new Stop(`Even ${fit} s of the video is ${mb(bytes)} after shrinking (over ${mb(budget)}). Ask for a shorter part with seconds.`);
  } else if (part.start || part.seconds) {
    notes.push(`Watched ${clock(first)}${part.seconds ? `–${clock(first + part.seconds)}` : " to the end"}.`);
  }
  return { file: out, mime: "video/mp4", bytes, notes };
}

async function extractFrames(
  file: string,
  part: { start?: number; seconds?: number },
  count: number,
  temp: string,
  progress: Progress,
  signal: AbortSignal | undefined,
): Promise<{ images: VisionImageContent[]; labels: string; span: string; notes: string[] }> {
  progress(`Taking ${count} frames from the video…`);
  const probe = await probeDuration(file, signal);
  if (probe.missing) throw new Stop(FFMPEG_MISSING);
  const first = part.start ?? 0;
  const total = probe.duration;
  const length = part.seconds ?? (total ? Math.max(0.1, total - first) : undefined);
  if (!length) throw new Stop("The video's length could not be read, so frames cannot be spread over it. Ask for a part with start and seconds.");
  const dir = path.join(temp, "frames");
  fs.mkdirSync(dir);
  const r = await runFfmpeg(frameArgs(file, dir, { start: part.start, seconds: length, count }), signal);
  if (r.code !== 0) throw new Stop(`ffmpeg could not take frames from the video: ${r.stderr.trim().split("\n").slice(-3).join(" ")}`);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".jpg")).sort();
  if (files.length === 0) throw new Stop("ffmpeg took no frames from the video.");
  const step = length / files.length;
  const images = files.map((f) => ({ type: "image" as const, mimeType: "image/jpeg", data: fs.readFileSync(path.join(dir, f)).toString("base64") }));
  const labels = `The ${files.length} images are frames in order, at ${files.map((_, i) => frameTime(first + (i + 0.5) * step, step)).join(", ")}.`;
  const span = `${clock(first)}–${clock(first + length)}`;
  const notes = [`Frames are stills a ${step.toFixed(1)} s apart — movement between them and sound are not seen.`];
  if (total && (first > 0 || first + length < total - 0.5)) notes.push(`Only ${span} of ${clock(total)} was looked at.`);
  return { images, labels, span, notes };
}
