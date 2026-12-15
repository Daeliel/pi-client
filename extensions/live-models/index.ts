import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CONFIG_DIR_NAME } from "../shared/config-paths";
import { completeVision } from "../shared/model-complete";
import { syncOwnedTools } from "../shared/tool-activation";
import { answersText, ASK_SYSTEM, ASK_TOOL, loadedText, mentionsAskingModels, splitSpec, type Answer, type LoadedModel } from "./ask";

/**
 * Live model lists for your own servers. A provider in ~/.pi/agent/models.json with
 * `"liveModels": true` gets its models from the server's /models endpoint — load a model
 * on the server and it is in /model, no editing. The models listed in models.json stay
 * as templates: a live model takes thinking levels, sampling and limits from the closest
 * one by name, and the server's own context window and image support win over them.
 */

/** Startup waits this long for each server (Pi waits for extension factories). */
export const STARTUP_TIMEOUT_MS = 2500;
const REFRESH_TIMEOUT_MS = 8000;
/** After a live server did not answer, messages go out without looking at its list for this long. */
const RETRY_LOOK_MS = 30_000;
const MODEL_ON_COMMAND_LINE = /(^|\s)(--model|--models|-m)(\s|=|$)/;
const modelChosenOnCommandLine = () => MODEL_ON_COMMAND_LINE.test(process.argv.slice(2).join(" "));
/** Flags that pick the model or continue a session: then the model in use is not a fallback. */
const CHOSEN_ON_COMMAND_LINE = /(^|\s)(--model|--models|-m|--continue|-c|--resume|-r|--session)(\s|=|$)/;

interface ProviderEntry {
  baseUrl?: string;
  api?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  liveModels?: boolean;
  models?: Array<Record<string, unknown> & { id: string }>;
}

export interface LiveProvider {
  name: string;
  baseUrl: string;
  api: string;
  apiKey?: string;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  templates: Array<Record<string, unknown> & { id: string }>;
}

/**
 * What an OpenAI-compatible /models lists. The window and image support are not standard:
 * vLLM adds `max_model_len`, llama.cpp `meta.n_ctx` and `architecture.input_modalities`, some
 * gateways `context_window` / `context_length` and `capabilities`. Servers that list neither
 * (LM Studio, Ollama, older llama.cpp) are asked through their own API — see `enrichServed`.
 */
export interface ServedModel {
  id: string;
  context_window?: number;
  context_length?: number;
  max_model_len?: number;
  capabilities?: string[];
  meta?: { n_ctx?: number };
  architecture?: { input_modalities?: string[] };
  /**
   * `"eyes"`: a model the server lists only to read images for another one. It is
   * offered under /vision and never counted as the main model the server serves.
   */
  role?: string;
}

export function liveProviders(modelsJson: unknown): LiveProvider[] {
  const providers = (modelsJson as { providers?: Record<string, ProviderEntry> } | null)?.providers ?? {};
  const out: LiveProvider[] = [];
  for (const [name, p] of Object.entries(providers)) {
    if (p?.liveModels !== true || typeof p.baseUrl !== "string") continue;
    out.push({
      name,
      baseUrl: p.baseUrl.replace(/\/+$/, ""),
      api: p.api ?? "openai-completions",
      apiKey: p.apiKey,
      headers: p.headers,
      compat: p.compat,
      templates: Array.isArray(p.models) ? p.models.filter((m) => typeof m?.id === "string") : [],
    });
  }
  return out;
}

const tokens = (id: string) => id.toLowerCase().split(/[-_.:/\s]+/).filter(Boolean);

/** The listed model a served one is a variant of: most shared name parts, at least two. */
export function pickTemplate<T extends { id: string }>(id: string, templates: T[]): T | undefined {
  const exact = templates.find((t) => t.id === id);
  if (exact) return exact;
  const want = new Set(tokens(id));
  let best: T | undefined;
  let bestScore = 1;
  for (const t of templates) {
    const score = tokens(t.id).filter((x) => want.has(x)).length;
    if (score > bestScore) {
      best = t;
      bestScore = score;
    }
  }
  return best;
}

const IMAGE_CAPS = new Set(["see", "vision", "image", "images", "multimodal"]);

export function toModelConfig(served: ServedModel, provider: LiveProvider): ProviderModelConfig {
  const t = pickTemplate(served.id, provider.templates) as Record<string, unknown> | undefined;
  const ctx = servedWindow(served) ?? (t?.contextWindow as number | undefined) ?? 131072;
  const caps = served.capabilities ?? served.architecture?.input_modalities;
  const input: ("text" | "image")[] = caps
    ? caps.some((c) => IMAGE_CAPS.has(c.toLowerCase()))
      ? ["text", "image"]
      : ["text"]
    : ((t?.input as ("text" | "image")[] | undefined) ?? ["text"]);
  const maxTokens = Math.min((t?.maxTokens as number | undefined) ?? Math.min(32768, Math.floor(ctx / 4)), ctx);
  const compat = { ...(provider.compat ?? {}), ...((t?.compat as Record<string, unknown> | undefined) ?? {}) };
  const model: Record<string, unknown> = {
    id: served.id,
    name: t?.id === served.id && typeof t.name === "string" ? t.name : served.id,
    api: provider.api,
    baseUrl: provider.baseUrl,
    reasoning: (t?.reasoning as boolean | undefined) ?? false,
    input,
    contextWindow: ctx,
    maxTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  for (const k of ["thinkingLevelMap", "samplingParams", "headers", "promptCache"]) if (t?.[k] !== undefined) model[k] = t[k];
  if (served.role === "eyes") {
    // A thinking eyes model can spend its whole answer thinking and return no description.
    // pi-ai sends chat_template_kwargs only for reasoning models; templates without the flag ignore it.
    model.reasoning = true;
    compat.thinkingFormat = "chat-template";
    compat.chatTemplateKwargs = { enable_thinking: false };
  }
  if (Object.keys(compat).length) model.compat = compat;
  return model as unknown as ProviderModelConfig;
}

export function servedWindow(served: ServedModel): number | undefined {
  const n = served.context_window ?? served.context_length ?? served.max_model_len ?? served.meta?.n_ctx;
  return typeof n === "number" && n > 0 ? n : undefined;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

async function getJson(fetchFn: Fetch, url: string, init: RequestInit): Promise<unknown> {
  try {
    const res = await fetchFn(url, init);
    return res.ok ? await res.json() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fill in the window and image support a server left out of /models, from where each kind of
 * server reports them. Each answer is checked by shape, so asking the wrong kind of server
 * costs a 404 and changes nothing.
 * - llama.cpp: GET /props — `default_generation_settings.n_ctx` (the window one request gets,
 *   after the slots split it) and `modalities.vision`.
 * - LM Studio: GET /api/v0/models — `loaded_context_length` and `type: "vlm"`.
 * - Ollama: GET /api/ps — `context_length` of the loaded model; POST /api/show — `capabilities`.
 *   A model's training length is not used: Ollama serves far less unless told otherwise.
 */
export async function enrichServed(provider: LiveProvider, served: ServedModel[], signal: AbortSignal, fetchFn: Fetch = fetch): Promise<ServedModel[]> {
  const isLlamaCpp = served.some((m) => m.meta !== undefined);
  const needWindow = served.some((m) => servedWindow(m) === undefined) || isLlamaCpp;
  const needImages = served.some((m) => !m.capabilities && !m.architecture?.input_modalities);
  if (!needWindow && !needImages) return served;
  const root = provider.baseUrl.replace(/\/v1$/, "");
  const key = resolveKey(provider.apiKey);
  const headers = { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(provider.headers ?? {}) };
  const init = { headers, signal };

  const [props, lms, ps] = await Promise.all([
    getJson(fetchFn, `${root}/props`, init),
    getJson(fetchFn, `${root}/api/v0/models`, init),
    getJson(fetchFn, `${root}/api/ps`, init),
  ]);
  const llama = props as { default_generation_settings?: { n_ctx?: number }; modalities?: { vision?: boolean } } | undefined;
  const lmsModels = ((lms as { data?: unknown[] } | undefined)?.data ?? []) as { id?: string; type?: string; loaded_context_length?: number }[];
  const ollamaLoaded = ((ps as { models?: unknown[] } | undefined)?.models ?? []) as { name?: string; model?: string; context_length?: number }[];
  const isOllama = Array.isArray((ps as { models?: unknown } | undefined)?.models);

  return Promise.all(
    served.map(async (m) => {
      const out: ServedModel = { ...m };
      const slotWindow = llama?.default_generation_settings?.n_ctx;
      if (typeof slotWindow === "number" && slotWindow > 0 && served.length === 1) {
        out.context_window = slotWindow; // more exact than meta.n_ctx when slots split the window
        if (!out.capabilities && typeof llama?.modalities?.vision === "boolean") out.capabilities = llama.modalities.vision ? ["text", "vision"] : ["text"];
      }
      const lm = lmsModels.find((x) => x.id === m.id);
      if (lm) {
        if (servedWindow(out) === undefined && typeof lm.loaded_context_length === "number") out.context_window = lm.loaded_context_length;
        if (!out.capabilities && typeof lm.type === "string") out.capabilities = lm.type === "vlm" ? ["text", "vision"] : ["text"];
      }
      const ol = ollamaLoaded.find((x) => x.name === m.id || x.model === m.id);
      if (ol && servedWindow(out) === undefined && typeof ol.context_length === "number") out.context_window = ol.context_length;
      if (isOllama && !out.capabilities) {
        const show = (await getJson(fetchFn, `${root}/api/show`, { ...init, method: "POST", body: JSON.stringify({ model: m.id }) })) as { capabilities?: string[] } | undefined;
        if (Array.isArray(show?.capabilities)) out.capabilities = show.capabilities.includes("vision") ? ["text", "vision"] : ["text"];
      }
      return out;
    }),
  );
}

/** settings.json may name the default model with its provider in front: `local-gpu/qwen3.6-27b`. */
export function bareModelId(provider: string, id: string): string {
  return id.startsWith(`${provider}/`) ? id.slice(provider.length + 1) : id;
}

/** models.json key syntax: $VAR / ${VAR}, a leading !command, or the key itself. */
export function resolveKey(raw: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!raw) return undefined;
  if (raw.startsWith("!")) {
    try {
      return execSync(raw.slice(1), { encoding: "utf8", timeout: 5000, windowsHide: true }).trim() || undefined;
    } catch {
      return undefined;
    }
  }
  const resolved = raw.replace(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a, b) => (m === "$$" ? "$" : (env[a ?? b] ?? "")));
  return resolved || undefined;
}

export async function fetchServed(provider: LiveProvider, signal: AbortSignal): Promise<ServedModel[]> {
  const key = resolveKey(provider.apiKey);
  const res = await fetch(`${provider.baseUrl}/models`, {
    headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(provider.headers ?? {}) },
    signal,
  });
  if (!res.ok) throw new Error(`${provider.name}: /models answered ${res.status}`);
  const body = (await res.json()) as { data?: ServedModel[] };
  return (body.data ?? []).filter((m) => typeof m?.id === "string");
}

// ---------- last seen lists: offline startup still shows what the server had ----------

const cacheFile = () => path.join(os.homedir(), CONFIG_DIR_NAME, "live-models.cache.json");

function readCache(): Record<string, ProviderModelConfig[]> {
  try {
    return JSON.parse(fs.readFileSync(cacheFile(), "utf8")) as Record<string, ProviderModelConfig[]>;
  } catch {
    return {};
  }
}

function writeCache(name: string, models: ProviderModelConfig[]): void {
  try {
    const all = readCache();
    all[name] = models;
    fs.mkdirSync(path.dirname(cacheFile()), { recursive: true });
    fs.writeFileSync(cacheFile(), `${JSON.stringify(all, null, 2)}\n`, "utf8");
  } catch {
    /* a missing cache only costs the offline list */
  }
}

function readModelsJson(): unknown {
  try {
    return JSON.parse(fs.readFileSync(path.join(getAgentDir(), "models.json"), "utf8").replace(/^﻿/, ""));
  } catch {
    return null;
  }
}

export default async function (pi: ExtensionAPI) {
  const providers = liveProviders(readModelsJson());
  if (providers.length === 0) return;
  const cache = readCache();
  /** What each provider lists now. */
  const current = new Map<string, ProviderModelConfig[]>();
  /** Per provider: ids the server marks as image readers (role "eyes"). */
  const eyes = new Map<string, Set<string>>();
  const failed = new Map<string, string>();

  async function load(p: LiveProvider, timeoutMs: number, signal?: AbortSignal): Promise<ProviderModelConfig[]> {
    const s = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    let served: ServedModel[];
    try {
      served = await fetchServed(p, s);
      if (served.length === 0) throw new Error("no model loaded");
      served = await enrichServed(p, served, s);
    } catch (e) {
      failed.set(p.name, e instanceof Error ? e.message : String(e));
      throw e;
    }
    const models = served.map((m) => toModelConfig(m, p));
    current.set(p.name, models);
    eyes.set(p.name, new Set(served.filter((m) => m.role === "eyes").map((m) => m.id)));
    failed.delete(p.name);
    writeCache(p.name, models);
    return models;
  }

  // At startup, so the loaded model is there for the default model and `pi --list-models`.
  await Promise.all(
    providers.map(async (p) => {
      try {
        await load(p, STARTUP_TIMEOUT_MS);
      } catch {
        if (cache[p.name]?.length) current.set(p.name, cache[p.name]!);
      }
    }),
  );

  for (const p of providers) {
    const models = current.get(p.name);
    pi.registerProvider(p.name, {
      baseUrl: p.baseUrl,
      api: p.api as never,
      ...(p.apiKey ? { apiKey: p.apiKey } : {}),
      ...(models?.length ? { models } : {}),
      // Opening /model refreshes every provider: whatever is loaded on the server now.
      async refreshModels(context) {
        const known = current.get(p.name) ?? [];
        if (!context.allowNetwork) {
          if (known.length) return known;
          throw new Error(`${p.name}: not checked yet`);
        }
        return load(p, REFRESH_TIMEOUT_MS, context.signal);
      },
    });
  }

  /** The main models a server serves — its image readers left out. */
  function servedIds(name: string): string[] {
    const helpers = eyes.get(name) ?? new Set<string>();
    return (current.get(name) ?? []).map((m) => m.id).filter((id) => !helpers.has(id));
  }

  /**
   * The model in use (or the default, when Pi could not find it and fell back) is no longer
   * what the server serves. One model served: switch to it. Several: say which.
   */
  async function checkCurrent(ctx: ExtensionContext, startedFresh = false, quiet = false) {
    const isLive = (provider: string) => providers.some((x) => x.name === provider);
    const onLive = Boolean(ctx.model && isLive(ctx.model.provider));
    // A continued session last ran on a live server, but Pi fell back elsewhere: that model is gone.
    const last = onLive || modelChosenOnCommandLine() ? null : lastSessionModel(ctx);
    const fellBack = Boolean(last && isLive(last.provider));
    const wanted = onLive ? { provider: ctx.model!.provider, id: ctx.model!.id } : fellBack ? last : defaultModel();
    const p = wanted && providers.find((x) => x.name === wanted.provider);
    if (!wanted || !p) return;
    if (failed.has(p.name)) {
      if (ctx.hasUI && !quiet) ctx.ui.notify(`${p.name}: could not read its model list (${failed.get(p.name)}) — showing the last one seen.`, "warning");
      return;
    }
    const ids = servedIds(p.name);
    // An image reader is loaded too: picked on purpose (--model, /model), it is not "not loaded".
    if (ids.length === 0 || ids.includes(wanted.id) || eyes.get(p.name)?.has(wanted.id)) return;
    // Switch from a model on this server, from Pi's fallback when the default was not found at a
    // fresh start, or when a continued session's model is gone. A model you chose on another
    // provider is left alone.
    if (ids.length === 1 && (onLive || !ctx.model || startedFresh || fellBack)) {
      const model = ctx.modelRegistry.find(p.name, ids[0]!);
      if (model && (await pi.setModel(model))) {
        if (ctx.hasUI) ctx.ui.notify(`${p.name} now serves ${ids[0]} (${wanted.id} is not loaded) — switched to it.`, "info");
        return;
      }
    }
    if (ctx.hasUI && !quiet) ctx.ui.notify(`${p.name} now serves ${ids.join(", ")} — ${wanted.id} is not loaded there. /model to switch.`, "warning");
  }

  /** The last model the session recorded (what a continued session ran on). */
  function lastSessionModel(ctx: ExtensionContext): { provider: string; id: string } | null {
    try {
      const branch = ctx.sessionManager.getBranch();
      for (let i = branch.length - 1; i >= 0; i--) {
        const e = branch[i]!;
        if (e.type === "model_change") return { provider: e.provider, id: bareModelId(e.provider, e.modelId) };
      }
    } catch {
      /* no session yet */
    }
    return null;
  }

  // Before each message: the server may have swapped its model since the last look.
  // A look is one quick GET; only a server that did not answer is left alone for a while.
  let lookFailedAt = 0;
  pi.on("input", async (_event, ctx) => {
    const p = ctx.model && providers.find((x) => x.name === ctx.model!.provider);
    if (!p || !ctx.isIdle() || Date.now() - lookFailedAt < RETRY_LOOK_MS) return { action: "continue" };
    try {
      await ctx.modelRegistry.refresh({ providers: [p.name], allowNetwork: true, force: true, signal: AbortSignal.timeout(STARTUP_TIMEOUT_MS) });
    } catch {
      /* reported through `failed` below */
    }
    if (failed.has(p.name)) {
      lookFailedAt = Date.now(); // unreachable: keep the model and let the request say so
      return { action: "continue" };
    }
    lookFailedAt = 0;
    await checkCurrent(ctx, false, true);
    return { action: "continue" };
  });

  function defaultModel(): { provider: string; id: string } | null {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(getAgentDir(), "settings.json"), "utf8").replace(/^﻿/, "")) as { defaultProvider?: string; defaultModel?: string };
      return s.defaultProvider && s.defaultModel ? { provider: s.defaultProvider, id: bareModelId(s.defaultProvider, s.defaultModel) } : null;
    } catch {
      return null;
    }
  }

  pi.on("session_start", async (event, ctx) => {
    await checkCurrent(ctx, event.reason === "startup" && !CHOSEN_ON_COMMAND_LINE.test(process.argv.slice(2).join(" ")));
  });

  // ---------- ask the loaded models ----------

  /** Through Pi's registry, so a model loaded a minute ago can be asked too. */
  async function refreshAll(ctx: ExtensionContext, signal?: AbortSignal): Promise<void> {
    const s = signal ? AbortSignal.any([signal, AbortSignal.timeout(REFRESH_TIMEOUT_MS)]) : AbortSignal.timeout(REFRESH_TIMEOUT_MS);
    try {
      await ctx.modelRegistry.refresh({ providers: providers.map((p) => p.name), allowNetwork: true, force: true, signal: s });
    } catch {
      /* a provider that failed is reported as unreachable */
    }
  }

  function loadedNow(): LoadedModel[] {
    return providers.flatMap((p) =>
      failed.has(p.name) ? [] : (current.get(p.name) ?? []).map((m) => ({ spec: `${p.name}/${m.id}`, eyes: eyes.get(p.name)?.has(m.id) ?? false })),
    );
  }

  const unreachable = () => [...failed.entries()].map(([name, why]) => `${name} (${why})`);

  async function askModels(ctx: ExtensionContext, question: string, specs: string[] | undefined, maxTokens: number, signal?: AbortSignal): Promise<string> {
    await refreshAll(ctx, signal);
    const targets = specs?.length ? specs : loadedNow().map((m) => m.spec);
    if (targets.length === 0) return loadedText([], unreachable());
    const answers = await Promise.all(
      targets.map(async (spec): Promise<Answer> => {
        const started = Date.now();
        const seconds = () => Math.round((Date.now() - started) / 1000);
        const parts = splitSpec(spec);
        const model = parts && ctx.modelRegistry.find(parts.provider, parts.id);
        if (!model) return { spec, ok: false, text: "", error: "not in your model list (/model shows the names)", seconds: 0 };
        const r = await completeVision(ctx, model, ASK_SYSTEM, question, [], { signal, maxTokens });
        return { spec, ok: r.ok, text: r.text, error: r.error, seconds: seconds() };
      }),
    );
    return answersText(question, answers);
  }

  // Offered once a request is about other models answering: one more tool costs a small model accuracy.
  let askWanted = false;
  pi.on("session_start", async () => {
    askWanted = false;
    syncOwnedTools(pi, [ASK_TOOL], []);
  });
  pi.on("input", async (event) => {
    if (!askWanted && mentionsAskingModels(event.text)) askWanted = true;
    syncOwnedTools(pi, [ASK_TOOL], askWanted ? [ASK_TOOL] : []);  });

  pi.registerTool({
    name: ASK_TOOL,
    label: "Ask Models",
    description:
      "Ask the models loaded on the user's own servers the same question, and get their answers side by side — for a second opinion or to compare them. " +
      "Without a question: which models are loaded now. Their answers are theirs: report them as such.",
    parameters: Type.Object({
      question: Type.Optional(Type.String({ description: "The question, complete on its own: they have not seen this conversation." })),
      models: Type.Optional(Type.Array(Type.String(), { description: "Only these, as provider/id. Default: every loaded model." })),
      max_tokens: Type.Optional(Type.Number({ description: "Longest answer each, in tokens (default 1500)." })),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const question = params.question?.trim();
      if (!question) {
        await refreshAll(ctx, signal);
        return { content: [{ type: "text", text: loadedText(loadedNow(), unreachable()) }], details: {} };
      }
      const text = await askModels(ctx, question, params.models, Math.max(64, Math.round(params.max_tokens ?? 1500)), signal);
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  pi.registerCommand("ask-models", {
    description: "Ask every model loaded on your servers the same question (no question: list them)",
    handler: async (args, ctx) => {
      const question = args.trim();
      const signal = AbortSignal.timeout(10 * 60_000);
      if (!question) {
        await refreshAll(ctx, signal);
        ctx.ui.notify(`${loadedText(loadedNow(), unreachable())}\n\nAsk them all: /ask-models <question>`, "info");
        return;
      }
      ctx.ui.notify(`Asking ${loadedNow().length || "the loaded"} model(s)…`, "info");
      ctx.ui.notify(await askModels(ctx, question, undefined, 1500, signal), "info");
    },
  });

  pi.registerCommand("live-models", {
    description: "Models your own servers are serving now (providers with liveModels in models.json)",
    handler: async (_args, ctx) => {
      const lines: string[] = [];
      for (const p of providers) {
        try {
          await ctx.modelRegistry.refresh({ providers: [p.name], allowNetwork: true, force: true, signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS) });
        } catch {
          /* reported below */
        }
        const ids = servedIds(p.name);
        const helpers = [...(eyes.get(p.name) ?? [])];
        lines.push(
          `${p.name}: ${failed.has(p.name) ? `unreachable (${failed.get(p.name)}); last seen ` : ""}${ids.length ? ids.join(", ") : "nothing"}` +
            (helpers.length ? ` · reads images: ${helpers.join(", ")} (/vision)` : ""),
        );
      }
      ctx.ui.notify(lines.join("\n"), "info");
      await checkCurrent(ctx);
    },
  });
}
