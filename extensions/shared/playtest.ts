/**
 * Playtest mode: the model builds what it is asked and hands over to the user, who is the
 * only check. While it is on, the gates (verify, scenarios, browser console, QA, polish,
 * autopilot, moment checks) and their procedures stay out of the way, and their tools are
 * hidden. Helpers (anti-loop, vision relay, research, status line) keep working.
 *
 * State lives on globalThis: every extension gets its own module instance.
 */

const KEY = Symbol.for("pi-client.playtest");

interface PlaytestState {
  /** /playtest on — for the session. */
  session: boolean;
  /** /once playtest — until the user says the work is good. */
  once: boolean;
  /** An autopilot run at effort Draft is building: no checks, but no per-change hand-over either. */
  draft: boolean;
}

function state(): PlaytestState {
  const g = globalThis as typeof globalThis & { [KEY]?: PlaytestState };
  if (!g[KEY]) g[KEY] = { session: false, once: false, draft: false };
  return g[KEY];
}

/** Playtest mode itself: the model hands each change over to the user. */
export function playtestOn(): boolean {
  const s = state();
  return s.session || s.once;
}

/** The checks stay out of the way: playtest mode, or an autopilot Draft run. Gates ask this. */
export function checksOff(): boolean {
  return playtestOn() || state().draft;
}

/** Autopilot sets this while a Draft run is building, and clears it when the run stops. */
export function setDraftRun(on: boolean): void {
  state().draft = on;
}

export function draftRunOn(): boolean {
  return state().draft;
}

export function setPlaytestSession(on: boolean): void {
  state().session = on;
  if (!on) state().once = false;
}

export function playtestSession(): boolean {
  return state().session;
}

export function armPlaytestOnce(): void {
  state().once = true;
}

export function endPlaytestOnce(): void {
  state().once = false;
}

/**
 * Autopilot needs its gates: starting or resuming a run turns playtest off (session and once).
 * True when it was on. The playtest extension notices and saves the change on its next sync.
 */
export function turnOffPlaytest(): boolean {
  const was = playtestOn();
  setPlaytestSession(false);
  return was;
}

/** A Draft run still needs these: they are how the run itself moves on. */
export const DRAFT_RUN_TOOLS = new Set(["defer_items", "finish_autopilot"]);

/** Tools that check or gate work — hidden while the checks are off (see checksOff). */
export const GATED_TOOLS = new Set([
  "verify",
  "scaffold_scenario",
  "define_scenarios",
  "run_scenarios",
  "capture_page_screenshot",
  "play",
  "play_save_spec",
  "confirm_visual_qa",
  "set_result_bar",
  "propose_scenario_cleanup",
  "light_change",
  "ask_user_to_verify",
  "polish_report",
  "polish_surfaces",
  "start_autopilot",
  "defer_items",
  "finish_autopilot",
  "moment_check",
]);
