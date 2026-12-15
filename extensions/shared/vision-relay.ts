import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, foundationConfigPaths } from "./config-paths";
import { completeVision, type AnyModel } from "./model-complete";
import { clipMiddle } from "./output";
import type { VisionImageContent } from "../scenarios/vision";
import { readJsonConfig } from "./json-config";

export interface VisionRelayConfig {
  /** Master switch. When false, images are attached as today even if the session is text-only. */
  enabled: boolean;
  /** "provider/modelId". Empty = first vision-capable model with auth (not the session model). */
  relayModel: string;
  maxTokens: number;
  /**
   * Images sent with one request, in bytes of base64. Older screenshots beyond it are left
   * out of what is sent (the session keeps them), so a long session stays under the
   * server's request size limit. 0 = no limit. Applies to every session model.
   */
  maxImageBytesPerRequest: number;
  /**
   * Use the relay model even when the session model can see images itself — e.g. a
   * stronger vision model on another server. Off: the relay is for text-only models.
   */
  overrideModelVision: boolean;
  /**
   * Let Auto pick a vision model on a cloud host. Off: Auto stays on this PC, the local
   * network and the session model's own provider, so screenshots and pasted images never
   * leave for a host the user did not choose. A cloud model chosen by name (`relayModel`,
   * /vision) is always used.
   */
  allowCloudAuto: boolean;
}

export const DEFAULT_CONFIG: VisionRelayConfig = {
  enabled: true,
  relayModel: "",
  overrideModelVision: false,
  allowCloudAuto: false,
  maxTokens: 900,
  maxImageBytesPerRequest: 32 * 1024 * 1024,
};

export interface VisionModelResolution {
  model: AnyModel | null;
  reason?: string;
}

export type SessionVisionPart = { type: "text"; text: string } | VisionImageContent;

const CAPTION_SYSTEM = `You are the eyes of a text-only coding agent that cannot see images.
You are told what the agent is checking. Answer THAT question from the pixels — do not guess from the context text.
Be concrete: name the screen/page/state, quote visible text and controls, and report errors and layout problems (overlap, clipped, blank/white, misaligned).
Do not write code or suggest file edits. Use the reply format you are given. 350 words max.`;

/** How much of the harness message the captioner sees (it only needs the question, not full logs). */
const CAPTION_CONTEXT_CHARS = 1800;

/**
 * User turn for the captioner: what the agent is checking, then a fixed reply format
 * whose first lines answer the question — a small text model reads those and acts.
 */
export function buildCaptionRequest(context: string, imageCount: number): string {
  const which = imageCount === 1 ? "this screenshot" : `these ${imageCount} screenshots (label them Image 1, Image 2, … in order)`;
  const ctx = context.trim()
    ? `What the agent is checking (from its harness):\n"""\n${clipMiddle(context, CAPTION_CONTEXT_CHARS, 0.6)}\n"""\n\n`
    : "";
  return `${ctx}Describe ${which} for the agent. Reply in exactly this form:
SCREEN: <which screen/page/state is shown>
MATCHES: <yes | no | unclear> — <does it show what the agent is checking for, and why>
BLANK: <yes | no>
PROBLEMS: <visible errors or layout problems, or "none">
DETAILS: <visible text, controls and layout that matter for the check>`;
}

function readJson(file: string): Partial<VisionRelayConfig> | null {
  return readJsonConfig<VisionRelayConfig>(file);
}

export function loadVisionRelayConfig(cwd: string): VisionRelayConfig {
  const layers = foundationConfigPaths(cwd, "vision.config.json");
  let cfg: VisionRelayConfig = { ...DEFAULT_CONFIG };
  for (const file of layers) {
    const override = readJson(file);
    if (!override) continue;
    cfg = { ...cfg, ...override };
  }
  if (!Number.isFinite(cfg.maxTokens) || cfg.maxTokens < 100) cfg.maxTokens = DEFAULT_CONFIG.maxTokens;
  if (!Number.isFinite(cfg.maxImageBytesPerRequest) || cfg.maxImageBytesPerRequest < 0) {
    cfg.maxImageBytesPerRequest = DEFAULT_CONFIG.maxImageBytesPerRequest;
  }
  return cfg;
}

export function userVisionConfigPath(): string {
  return path.join(os.homedir(), CONFIG_DIR_NAME, "vision.config.json");
}

export function projectVisionConfigPath(cwd: string): string {
  return path.join(cwd, CONFIG_DIR_NAME, "vision.config.json");
}

export function persistVisionRelay(
  cwd: string,
  patch: Partial<VisionRelayConfig>,
  scope: "user" | "project",
): string {
  const target = scope === "user" ? userVisionConfigPath() : projectVisionConfigPath(cwd);
  const dir = path.dirname(target);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const existing = readJson(target) ?? {};
  fs.writeFileSync(target, `${JSON.stringify({ ...existing, ...patch }, null, 2)}\n`, "utf8");
  return target;
}

export function sessionSeesImages(ctx: ExtensionContext): boolean {
  return Boolean(ctx.model?.input?.includes("image"));
}

/** Images go to the relay model: the session cannot see them, or the user chose the relay over its own vision. */
export function relayWanted(ctx: ExtensionContext, config: VisionRelayConfig): boolean {
  return config.enabled && (!sessionSeesImages(ctx) || config.overrideModelVision);
}

/** Where a model runs, so the user knows where screenshots go before choosing it. */
export function whereServed(baseUrl: string | undefined): string {
  let host = "";
  try {
    host = new URL(baseUrl ?? "").hostname.toLowerCase();
  } catch {
    return "built in";
  }
  if (!host || host === "localhost" || host === "::1" || host === "[::1]" || /^127\./.test(host)) return "this PC";
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(host) || host.endsWith(".local") || host.endsWith(".lan") || !host.includes(".")) return "your network";
  return `cloud: ${host}`;
}

export interface VisionChoice {
  spec: string;
  where: string;
  up: boolean;
}

/** Every model that can see images, with where it runs and whether its server answers. */
export async function listVisionChoices(ctx: ExtensionContext, isUp: (model: AnyModel) => Promise<boolean> = defaultIsUp): Promise<VisionChoice[]> {
  const specs = listVisionModels(ctx);
  return Promise.all(
    specs.map(async (spec) => {
      const slash = spec.indexOf("/");
      const model = ctx.modelRegistry.find(spec.slice(0, slash), spec.slice(slash + 1));
      const baseUrl = (model as { baseUrl?: string } | undefined)?.baseUrl;
      return { spec, where: whereServed(baseUrl), up: model ? await isUp(model) : false };
    }),
  );
}

export function listVisionModels(ctx: ExtensionContext): string[] {
  return ctx.modelRegistry
    .getAvailable()
    .filter((m) => m.input?.includes("image"))
    .map((m) => `${m.provider}/${m.id}`);
}

export function resolveVisionModel(
  ctx: ExtensionContext,
  spec: string,
  opts?: { emptyReason?: string; kind?: string },
): VisionModelResolution {
  const kind = opts?.kind ?? "vision model";
  const trimmed = spec.trim();
  if (!trimmed) return { model: null, reason: opts?.emptyReason ?? `no ${kind} configured` };
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return { model: null, reason: `${kind} must be "provider/modelId", got "${trimmed}"` };
  const provider = trimmed.slice(0, slash);
  const id = trimmed.slice(slash + 1);
  const model = ctx.modelRegistry.find(provider, id);
  if (!model) return { model: null, reason: `${kind} ${trimmed} not found in models.json` };
  if (!model.input?.includes("image")) {
    return { model: null, reason: `${kind} ${trimmed} is text-only (cannot see screenshots)` };
  }
  if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
    return { model: null, reason: `${kind} ${trimmed} has no auth configured` };
  }
  return { model };
}

/**
 * Order auto-pick candidates: the session model's own provider first (for a local setup
 * that is the local server), then everything else. Without this, any cloud key that
 * happens to be in the environment could win and screenshots would leave the machine.
 */
export function rankRelayCandidates(available: string[], sessionProvider: string | undefined, sessionKey: string): string[] {
  const others = available.filter((m) => m !== sessionKey);
  const sameProvider = sessionProvider ? others.filter((m) => m.startsWith(`${sessionProvider}/`)) : [];
  const rest = others.filter((m) => !sameProvider.includes(m));
  return [...sameProvider, ...rest];
}

/**
 * The vision models Auto may use, best first. A key that happens to be in the environment
 * (AWS, a cloud API key) makes that provider's models "available": Auto must not send the
 * user's screenshots there on its own. Models on this PC, on the local network, or on the
 * provider the session already talks to are fine; cloud ones only with `allowCloudAuto`.
 * `cloudOnly` lists what was left out, for the message.
 */
export function autoRelayCandidates(
  ctx: ExtensionContext,
  config: VisionRelayConfig = ctx.cwd ? loadVisionRelayConfig(ctx.cwd) : DEFAULT_CONFIG,
): { specs: string[]; cloudOnly: string[] } {
  const sessionKey = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
  const ranked = rankRelayCandidates(listVisionModels(ctx), ctx.model?.provider, sessionKey);
  if (config.allowCloudAuto) return { specs: ranked, cloudOnly: [] };
  const specs: string[] = [];
  const cloudOnly: string[] = [];
  for (const spec of ranked) {
    const slash = spec.indexOf("/");
    const provider = spec.slice(0, slash);
    const model = ctx.modelRegistry.find(provider, spec.slice(slash + 1));
    const cloud = whereServed((model as { baseUrl?: string } | undefined)?.baseUrl).startsWith("cloud");
    if (cloud && provider !== ctx.model?.provider) cloudOnly.push(spec);
    else specs.push(spec);
  }
  return { specs, cloudOnly };
}

/** How long a server's answer (or silence) is trusted before it is asked again. */
const PROBE_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 1500;
const probed = new Map<string, { up: boolean; at: number }>();

/**
 * Whether a model's server answers at all. Any HTTP answer counts (a cloud API says 401
 * without a key in the probe); only no connection or a timeout is down. A model with no
 * real address (port 0, no URL) is not asked.
 */
export async function serverUp(baseUrl: string | undefined, now = Date.now()): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(baseUrl ?? "");
  } catch {
    return true;
  }
  if (!/^https?:$/.test(url.protocol) || url.port === "0") return true;
  const seen = probed.get(url.origin + url.pathname);
  if (seen && now - seen.at < PROBE_TTL_MS) return seen.up;
  let up = true;
  try {
    await fetch(`${baseUrl!.replace(/\/+$/, "")}/models`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
  } catch {
    up = false;
  }
  probed.set(url.origin + url.pathname, { up, at: Date.now() });
  return up;
}

export interface RelayPick extends VisionModelResolution {
  /** Vision models skipped because their server is not answering. */
  down: string[];
}

type IsUp = (model: AnyModel) => Promise<boolean>;
const defaultIsUp: IsUp = (model) => serverUp((model as { baseUrl?: string }).baseUrl);

/**
 * Configured relay, or the best-ranked vision model that is not the session model and whose
 * server answers. A configured relay is never swapped for another: if it is down, that is the answer.
 */
export async function pickRelayModel(ctx: ExtensionContext, configuredSpec: string, isUp: IsUp = defaultIsUp): Promise<RelayPick> {
  const trimmed = configuredSpec.trim();
  if (trimmed) {
    const res = resolveVisionModel(ctx, trimmed, { kind: "relay model" });
    if (res.model && !(await isUp(res.model))) {
      return { model: null, reason: `relay model ${trimmed} is set, but its server is not answering`, down: [trimmed] };
    }
    return { ...res, down: [] };
  }
  const { specs: ranked, cloudOnly } = autoRelayCandidates(ctx);
  if (ranked.length === 0) {
    const reason = cloudOnly.length
      ? `the only models that can see images are on cloud hosts (${cloudOnly.slice(0, 3).join(", ")}${cloudOnly.length > 3 ? ", …" : ""}) — ` +
        "Auto does not send images there on its own; choose one with /vision to allow it"
      : "no vision-capable model with auth in models.json";
    return { model: null, reason, down: [] };
  }
  const resolved = ranked.map((spec) => ({ spec, res: resolveVisionModel(ctx, spec, { kind: "relay model" }) }));
  // Ask every server at once: one down server must not add its timeout to the next one's.
  const up = await Promise.all(resolved.map(({ res }) => (res.model ? isUp(res.model) : Promise.resolve(false))));
  const down = resolved.filter(({ res }, i) => res.model && !up[i]).map(({ spec }) => spec);
  const first = resolved.findIndex(({ res }, i) => res.model && up[i]);
  if (first >= 0) return { model: resolved[first]!.res.model, down };
  if (down.length) return { model: null, reason: `no vision model is answering (${down.join(", ")} not reachable)`, down };
  return { model: null, reason: resolved[0]!.res.reason ?? "no usable vision model", down };
}

/** Pull Pi `input` event images into the shape the relay already captions. */
/**
 * A tool's result with its images replaced by the relay's description (the built-in read tool
 * opening a .jpg, for one), or undefined when there is nothing to replace. Pi drops the images
 * for a text-only model otherwise, and the model guesses.
 */
export async function relayToolImages(
  ctx: ExtensionContext,
  content: readonly { type: string; text?: string }[],
  path?: string,
): Promise<SessionVisionPart[] | undefined> {
  const images = inputImagesToRelay(content);
  if (images.length === 0 || !relayWanted(ctx, loadVisionRelayConfig(ctx.cwd))) return undefined;
  const intro = content.filter((p) => p.type === "text" && p.text).map((p) => p.text).join("\n\n") || "The tool returned image(s).";
  return presentVisionToSession(ctx, intro, images, path ? [path] : [], { checklist: false });
}

export function inputImagesToRelay(images: unknown): VisionImageContent[] {
  if (!Array.isArray(images)) return [];
  const out: VisionImageContent[] = [];
  for (const raw of images) {
    if (!raw || typeof raw !== "object") continue;
    const img = raw as Record<string, unknown>;
    if (img.type !== "image") continue;
    const mimeType = typeof img.mimeType === "string" ? img.mimeType : "";
    const data = typeof img.data === "string" ? img.data : "";
    if (!mimeType || !data) continue;
    out.push({ type: "image", mimeType, data });
  }
  return out;
}

export function formatRelayedMessage(
  intro: string,
  paths: string[],
  caption: string,
  relayName: string,
  /** The user chose the relay over the session model's own vision. */
  chosen = false,
): string {
  const lines = [intro];
  if (paths.length > 0) {
    lines.push("", "Screenshots (described, not attached):", ...paths.map((p) => `  - ${p}`));
  }
  lines.push(
    "",
    chosen
      ? `Vision relay (${relayName}) described the screenshot(s) — the user chose it to read images for you:`
      : `Vision relay (${relayName}) described the screenshot(s) because the session model is text-only:`,
    "",
    caption.trim(),
  );
  return lines.join("\n");
}

/**
 * Attach images when the session can see them; otherwise caption via a vision model
 * and send text only. Replaces raw image attach on text-only sessions — does not add a second path.
 */
export async function presentVisionToSession(
  ctx: ExtensionContext,
  intro: string,
  images: VisionImageContent[],
  paths: string[],
  /** checklist: false — not a layout review, so no QA checklist (play mode steps). */
  opts: { source?: "harness" | "user"; checklist?: boolean } = {},
): Promise<SessionVisionPart[]> {
  if (images.length === 0) {
    return [{ type: "text", text: intro }];
  }

  const config = loadVisionRelayConfig(ctx.cwd);
  const { buildVisionContent, buildVisionMessage } = await import("../scenarios/vision");
  const fromUser = opts.source === "user";
  const attach = () => buildVisionContent(intro, images, paths, opts.checklist ?? true);
  if (!relayWanted(ctx, config)) return attach();

  // A user's pasted image is not a QA screenshot: no QA checklist, and when the model
  // cannot see it, it must ask rather than guess.
  const unseen = (why: string) =>
    fromUser
      ? `${intro}\n\n[The user attached ${images.length} image(s). You cannot see images and ${why}. ` +
        `Ask the user to describe what the image shows before acting on it.]`
      : `${buildVisionMessage(intro, paths, opts.checklist ?? true)}\n\n${why}`;

  const picked = await pickRelayModel(ctx, config.relayModel);
  // Chosen over the model's own vision but not reachable now: the model can still look itself.
  if (!picked.model && sessionSeesImages(ctx)) return attach();
  if (!picked.model) {
    const note =
      `Vision relay: session model is text-only and ${picked.reason}. ` +
      `Screenshots stay on disk; the model cannot see them. /vision model <provider/id>`;
    if (ctx.hasUI) ctx.ui.notify(note, "warning");
    return [{ type: "text", text: unseen(fromUser ? `no vision model is configured (${picked.reason})` : note) }];
  }

  const relayName = `${picked.model.provider}/${picked.model.id}`;
  if (ctx.hasUI) {
    ctx.ui.notify(`Vision relay: ${relayName} describing ${images.length} screenshot(s) for the text-only session.`, "info");
    ctx.ui.setWorkingMessage("Vision relay: describing screenshot…");
  }

  const userText = buildCaptionRequest(intro, images.length);

  try {
    const reply = await completeVision(ctx, picked.model, CAPTION_SYSTEM, userText, images, {
      signal: ctx.signal,
      maxTokens: config.maxTokens,
    });
    if (!reply.ok || !reply.text.trim()) {
      const err = reply.error ?? "empty description";
      const note = `Vision relay (${relayName}) failed (${err}). Screenshots are on disk only.`;
      if (ctx.hasUI) ctx.ui.notify(note, "warning");
      return [{ type: "text", text: unseen(fromUser ? `the vision relay failed (${err})` : note) }];
    }
    return [{ type: "text", text: formatRelayedMessage(intro, paths, reply.text, relayName, sessionSeesImages(ctx)) }];
  } finally {
    if (ctx.hasUI) ctx.ui.setWorkingMessage();
  }
}
