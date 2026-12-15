import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig as loadPlanConfig } from "../plan/config";
import { autopilotRunning } from "../plan/marks";
import { strictOn } from "./guard-strict";
import { playtestOn } from "./playtest";
import { simpleOn } from "./simple";

/**
 * The app channel: structured events for a graphical app that runs Pi in RPC mode.
 *
 * Each event is a session entry, `pi.appendEntry(APP_ENTRY, event)`. An RPC client receives it
 * as an `entry_appended` record; it is saved in the session file (an app can replay it later) and
 * never sent to the model. The terminal shows nothing different.
 *
 * Every event has two layers:
 *   say    — one plain sentence for someone who does not code: no paths, commands or jargon.
 *   detail — the technical text, the same the terminal shows.
 * Sentences in `say` are in the agent's first person ("I'd like to…") or neutral, never with a
 * name: the app decides what the agent is called.
 *
 * The types below are the schema. Bump APP_SCHEMA on any breaking change.
 */

export const APP_ENTRY = "pi-client.app";
export const APP_SCHEMA = 1;

/** What the agent is doing, in words an app can draw. */
export type AppPhase = "thinking" | "reading" | "changing" | "running" | "checking" | "researching" | "working" | "idle";

export interface ActivityEvent {
  kind: "activity";
  phase: AppPhase;
  /** The model's own words for its step ("Implementing colour change"), when it gave one. */
  step?: string;
  /** How much of the task is done, 0-100. */
  percent?: number;
  /** True when the percentage is the model's guess, false when it is counted from the plan. */
  estimated?: boolean;
  /** Files changed so far in this task. */
  changed?: number;
  say: string;
  detail?: string;
}

export interface ModeEvent {
  kind: "mode";
  /** The user tries the work and says good / not right, instead of the automatic checks. */
  playtest: boolean;
  /** Ask before every command that can change something. */
  strict: boolean;
  /** Strict mode is paused while autopilot runs (nobody there to answer). */
  strictPaused: boolean;
  /** Autopilot is building the plan on its own. */
  autopilot: boolean;
  /** Short, plain replies that show pictures and recordings instead of code. */
  simple: boolean;
  say: string;
}

export interface AskOption {
  /** Stable id an app can style by: "allow-once", "good", … */
  id: string;
  /** Plain label for a button. */
  label: string;
  /** The exact option string to send back in the extension_ui_response. */
  value: string;
}

export interface Handover {
  did: string[];
  tryIt: string[];
  watchFor: string[];
}

/**
 * Sent right before a dialog. An app pairs it with the next extension_ui_request whose title
 * equals `dialogTitle`, shows its own card, and answers that request with the chosen `value`.
 */
export interface AskEvent {
  kind: "ask";
  askId: string;
  /** question = a plain choice (select) or yes/no (confirm: the option with id "yes" confirms). */
  type: "permission" | "handover" | "tell" | "question";
  say: string;
  /** Why it is asked, in plain words. */
  why?: string;
  options: AskOption[];
  /** For permission: how much harm saying yes could do. */
  risk?: "low" | "medium" | "high";
  /** For type "handover". */
  handover?: Handover;
  /** For type "tell" (free text): an example of what to write. */
  placeholder?: string;
  /** The dialog's title exactly as Pi sends it. */
  dialogTitle: string;
  detail?: string;
  /**
   * "owner": a question for whoever gave Pi the task (an orchestrating agent, which may pass it
   * on to a person). Absent: for the person. Permission questions never carry it.
   */
  for?: "owner";
}

/** The project's edge: something the agent wanted to do was asked about, allowed or stopped. */
export interface EdgeEvent {
  kind: "edge";
  decision: "allowed" | "blocked";
  /** Who decided: the user, or a rule because nobody was there to ask. */
  by: "you" | "rule";
  /** Allowed for the rest of the session (that kind of action will not ask again). */
  forSession?: boolean;
  say: string;
  detail?: string;
}

/** Pictures or recordings put in front of the person (also drawn in the terminal). */
export interface ShowEvent {
  kind: "show";
  /** What they are looking at, in the agent's words. */
  say: string;
  files: { path: string; kind: "image" | "video"; poster?: string }[];
}

export type AppEvent = ActivityEvent | ModeEvent | AskEvent | EdgeEvent | ShowEvent;

/** Kinds that only matter while someone watches live: sent to an attached app only. */
const LIVE_ONLY = new Set<AppEvent["kind"]>(["activity"]);
/** Kinds whose repeats carry nothing new: an identical one in a row is dropped. */
const DEDUPE = new Set<AppEvent["kind"]>(["activity", "mode"]);

interface Store {
  last: Map<string, string>;
  seq: number;
}
const STORE_KEY = Symbol.for("pi-client.app-events");
function store(): Store {
  const g = globalThis as Record<symbol, Store | undefined>;
  return (g[STORE_KEY] ??= { last: new Map(), seq: 0 });
}

/** Forget what was sent, so the next event of each kind goes out (a new session started). */
export function resetAppEvents(): void {
  store().last.clear();
}

/** A new id for an ask (unique in this process). */
export function newAskId(): string {
  return `ask-${Date.now().toString(36)}-${(++store().seq).toString(36)}`;
}

/** Send one event. Never throws: the app channel must not break the agent. */
export function emitApp(pi: ExtensionAPI, ctx: Pick<ExtensionContext, "mode"> | undefined, event: AppEvent): void {
  try {
    if (LIVE_ONLY.has(event.kind) && ctx?.mode !== "rpc") return;
    const s = store();
    if (DEDUPE.has(event.kind)) {
      const key = JSON.stringify(event);
      if (s.last.get(event.kind) === key) return;
      s.last.set(event.kind, key);
    }
    pi.appendEntry(APP_ENTRY, { v: APP_SCHEMA, at: Date.now(), ...event });
  } catch {
    /* the channel is best effort */
  }
}

/** The modes as they are now. */
export function currentMode(cwd: string): ModeEvent {
  const playtest = playtestOn();
  const strict = strictOn();
  let autopilot = false;
  try {
    autopilot = autopilotRunning(cwd, loadPlanConfig(cwd).blueprintPath);
  } catch {
    /* no plan */
  }
  const strictPaused = strict && autopilot;
  const simple = simpleOn();
  const parts: string[] = [];
  if (autopilot) parts.push("Building the plan on my own");
  if (playtest) parts.push("you try each change and tell me if it's right");
  if (strict && !strictPaused) parts.push("I check with you before I run anything that changes things");
  if (strictPaused) parts.push("checking with you first is paused while I build on my own");
  if (simple) parts.push("I keep it short and show you instead of explaining code");
  const say = parts.length ? `${parts[0].charAt(0).toUpperCase()}${parts[0].slice(1)}${parts.length > 1 ? `; ${parts.slice(1).join("; ")}` : ""}.` : "Normal mode.";
  return { kind: "mode", playtest, strict, strictPaused, autopilot, simple, say };
}

/** Send the modes if they changed. */
export function emitMode(pi: ExtensionAPI, ctx: Pick<ExtensionContext, "mode" | "cwd">): void {
  emitApp(pi, ctx, currentMode(ctx.cwd));
}
