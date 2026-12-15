import * as fs from "node:fs";
import { isBlind } from "../shared/eyes";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadConfig, persistProjectConfig, type AutopilotConfig, type AutopilotScope } from "./config";
import {
  formatSummary,
  inScope,
  readBlueprint,
  setMark,
  tierCounts,
  writeBlueprint,
  type BlueprintItem,
  type Mark,
} from "../plan/blueprint";
import { budgetDecision, parseBudget } from "./budget";
import { proveItem, resolveSpecPath } from "./evidence";
import {
  commitCheckpoint,
  currentBranch,
  dirtyCount,
  git,
  gitAvailable,
  initRepo,
  isRepo,
  rollbackBefore,
  slugify,
  startRunBranch,
} from "./checkpoints";
import { refImagesFor } from "../plan/references";
import { buildBlueprintProcedure } from "../plan/procedure";
import { checkPlan, formatCoverage } from "../plan/check";
import { readPoints } from "../plan/sources";
import { itemContext, parseExperience } from "../plan/walkthrough";
import { buildMomentCheckPrompt, markAsked, momentContext, pendingMoments } from "../plan/moment-check";
import { loadVideoConfig } from "../shared/video";
import { loadConfig as loadPlanConfig } from "../plan/config";
import { hasImageSearch, setPlanning, syncPlanTools } from "../plan/state";
import {
  buildBrief,
  buildFinishCheck,
  buildPlaytest,
  buildReplan,
  buildRetry,
  buildDraftFinish,
  buildDraftStallNudge,
  buildStallNudge,
  formatMinutes,
} from "./procedure";
import { loadConfig as loadScenariosConfig, persistResultBar } from "../scenarios/config";
import { findJourneySpecs } from "../scenarios/spec-audit";
import { loadVisionImages } from "../scenarios/vision";
import { presentVisionToSession } from "../shared/vision-relay";
import { projectEditPath, isEditTool } from "../shared/edit-tools";
import { isGateClaimed, registerGateReset, tryClaimGate } from "../shared/gate-orchestrator";
import { setDraftRun, setPlaytestSession, turnOffPlaytest } from "../shared/playtest";
import { syncOwnedTools } from "../shared/tool-activation";
import { withGateWorkingMessage } from "../shared/working-status";
import { ChangeWindow, inPiDir, watchShellRuns } from "../shared/changes";
import { isCodePath } from "../shared/edit-tools";
import { STRICT_PAUSE_NOTE, strictOn } from "../shared/guard-strict";
import { askConfirm, askInput, askSelect } from "../shared/ask";
import type { ProofResult } from "./evidence";
import { writeFileAtomic } from "../shared/json-config";
import {
  buildWorksPrompt,
  casesBrief,
  casesGate,
  describeEffort,
  EFFORT_OPTIONS,
  effortFromOption,
  EFFORTS,
  isEffort,
  isDraft,
  emptyLedger,
  looksLevel,
  parseSecondOpinion,
  recordRound,
  roundInstructions,
  SECOND_OPINION_SYSTEM,
  SET_EACH,
  SIDE_EFFORTS,
  worksSection,
  worksSummary,
  type Effort,
  type RunEffort,
  type WorksGap,
  type WorksLedger,
} from "./effort";
import { runLooks } from "../shared/looks";
import { loadConfig as loadPolishConfig } from "../polish/config";
import { resolveCriticModel, runCriticCompletion } from "../polish/critic";
import { emitApp, emitMode } from "../shared/app-events";
import { setStatusPart } from "../shared/status-line";

const TOOLS = ["start_autopilot", "resume_autopilot", "defer_items", "finish_autopilot", "works_report"];

/** Times a done item may fail its re-check and be reopened before it is blocked as unstable. */
const MAX_REOPENS = 2;

/** Items in a row blocked for no progress before the run pauses. */
const STALLED_ITEMS_BEFORE_PAUSE = 3;

/** Run settings and bookkeeping. Progress itself lives in the blueprint's marks. */
interface RunState {
  status: "running" | "paused" | "done";
  goal: string;
  scope: AutopilotScope;
  budgetMinutes: number | null;
  /** Active time before the current running segment. */
  usedMs: number;
  checkpoints: { branch: string; from: string; baseSha: string } | null;
  /** Item id → checkpoint commit, in commit order. */
  commits: Array<{ id: string; sha: string; blocked: boolean }>;
  attempts: Record<string, number>;
  /** Authoritative marks: what evidence said. The file is reconciled to these. */
  marks: Record<string, { mark: Mark; note?: string }>;
  /** Manual items that were built (they cannot be proven; the user confirms them). */
  manualBuilt: string[];
  current: string | null;
  stalls: number;
  /** Items blocked in a row for making no progress — enough of them pauses the run. */
  stalledInRow?: number;
  /** Items finished (done, blocked or manual-built) in this run — the budget's pace. */
  finished: number;
  /** `finished` at the last re-plan request (one request per finished count). */
  replanAt: number;
  startedAt: string;
  stopReason?: string;
  /** Product bar: the one playtest turn before finishing has been asked for. */
  playtested?: boolean;
  /** Item id → times it was done and then failed the re-check at the end. */
  reopens?: Record<string, number>;
  /** How hard the run tries on each side (DESIGN 7a). Missing in runs started before effort existed. */
  effort?: RunEffort;
  /** A moment being checked as a whole: how it works, then how it looks. */
  stage?: Stage | null;
  /** How-it-works gaps per moment. */
  works?: Record<string, WorksLedger>;
  /** Looks passes run, and the screens still not polished after the last one. */
  looksPasses?: number;
  looksRaw?: string[];
  /** Items built at effort Draft: done because the model said so, never checked (DESIGN 7b). */
  unchecked?: string[];
}

interface Stage {
  moment: string;
  step: "works" | "looks";
  /** Works rounds sent (round 1 rides on the moment check), or looks passes run. */
  round: number;
  /** A round or pass was just sent: re-prove the moment's items when the model stops. */
  reprove: boolean;
}

/** Told to the model while a run is paused: it is not running, and it does not resume by itself. */
export function pausedNote(reason: string | undefined, current: string | null | undefined): string {
  return `AUTOPILOT is PAUSED${reason ? ` (${reason})` : ""}${current ? `, at item ${current}` : ""}. It is not running: nothing proves, ticks or hands you the next item. ` +
    "Do not tick or untick the [ ] marks in the blueprint yourself. If the user asks to resume or continue autopilot, call resume_autopilot; otherwise do what the user asks.";
}

/** A record of each autopilot message in the session (and of dropped duplicates), for tracing. */
const BRIEF_ENTRY = "pi-client-autopilot-sent";
/** An identical autopilot message within this long is a duplicate. */
const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;

export default function (pi: ExtensionAPI) {
  registerGateReset(pi);
  let configCache: AutopilotConfig | null = null;
  let run: RunState | null = null;
  /** Running segment start (ms); time only counts while running. */
  let segmentStart = 0;
  let editSerial = 0;
  let editsAtBrief = 0;
  /** User chose "don't offer again this session" or /autopilot off. */
  let sessionDisabled = false;
  let finishRequested = false;
  /**
   * The last run ended aborted. Anti-loop aborts too and then continues the session; only
   * an abort that leaves pi idle (no continuation started) is the user's Esc.
   */
  let abortPending = false;
  /** What changed since the last brief by any means — the shell included. */
  const changes = new ChangeWindow();

  watchShellRuns(pi);

  function cfg(ctx: ExtensionContext): AutopilotConfig {
    if (!configCache) configCache = loadConfig(ctx.cwd);
    return configCache;
  }

  /** Where the plan lives — owned by the plan extension's config. */
  function planPaths(ctx: ExtensionContext): { blueprintPath: string; refsDir: string } {
    return loadPlanConfig(ctx.cwd);
  }

  function notify(ctx: ExtensionContext, msg: string, kind: "info" | "warning" | "error" = "info") {
    if (ctx.hasUI) ctx.ui.notify(msg, kind);
  }

  /** The blueprint's Bar line wins; else the project's scenarios result bar. */
  function resultBar(ctx: ExtensionContext): "product" | "spec" | "unset" {
    const bp = readBlueprint(ctx.cwd, planPaths(ctx).blueprintPath);
    return bp?.parsed.bar ?? loadScenariosConfig(ctx.cwd).bar;
  }

  // ---------- run state on disk ----------

  /** Beside the blueprint, wherever the plan config puts it (plan/marks.ts reads it there). */
  function runFile(cwd: string): string {
    return path.resolve(cwd, path.dirname(loadPlanConfig(cwd).blueprintPath), "run.json");
  }

  /** The brief (or nudge) goes out now: progress is counted from here. */
  function markBrief(ctx: ExtensionContext) {
    editsAtBrief = editSerial;
    changes.restart(ctx.cwd);
  }

  /** Work on the item since the last brief — with an edit tool, or any other way. */
  function workedSinceBrief(ctx: ExtensionContext): boolean {
    if (editSerial !== editsAtBrief) return true;
    const specs = `${loadScenariosConfig(ctx.cwd).scenariosDir.replace(/\\/g, "/").replace(/\/+$/, "")}/`;
    return changes.changed().some((f) => isCodePath(f) && (!inPiDir(f) || f.startsWith(specs)));
  }

  function loadRun(cwd: string): RunState | null {
    try {
      const abs = runFile(cwd);
      if (!fs.existsSync(abs)) return null;
      return JSON.parse(fs.readFileSync(abs, "utf8")) as RunState;
    } catch {
      return null;
    }
  }

  function saveRun(ctx: ExtensionContext) {
    if (!run) return;
    writeFileAtomic(runFile(ctx.cwd), `${JSON.stringify(run, null, 2)}\n`);
  }

  function usedMinutes(): number {
    if (!run) return 0;
    const live = run.status === "running" && segmentStart ? Date.now() - segmentStart : 0;
    return (run.usedMs + live) / 60_000;
  }

  /** The run's effort; a run started before effort existed uses the configured default. */
  function effortOf(ctx: ExtensionContext): RunEffort {
    const e = cfg(ctx).effort;
    return run?.effort ?? { looks: e, works: e };
  }

  /** Effort Draft: build without checks, hand over at the end (DESIGN 7b). */
  function drafting(ctx: ExtensionContext): boolean {
    return isDraft(effortOf(ctx));
  }

  /** The checks stay out of the way exactly while a Draft run is running. */
  function syncDraft(ctx: ExtensionContext) {
    setDraftRun(run?.status === "running" && drafting(ctx));
  }

  /** Built as a draft: not re-proven later, listed as not checked in the report. */
  function isUnchecked(id: string): boolean {
    return Boolean(run?.unchecked?.includes(id));
  }

  function worksCap(ctx: ExtensionContext): number {
    return cfg(ctx).worksChecks[effortOf(ctx).works];
  }

  function closeSegment() {
    if (run && segmentStart) run.usedMs += Date.now() - segmentStart;
    segmentStart = 0;
  }

  // ---------- tools offered ----------

  function available(ctx: ExtensionContext): boolean {
    const config = cfg(ctx);
    if (!config.enabled || sessionDisabled) return false;
    return ctx.hasUI || config.headless === "allow";
  }

  function syncTools(ctx: ExtensionContext) {
    if (!available(ctx)) {
      syncOwnedTools(pi, TOOLS, []);
      return;
    }
    const wanted = ["start_autopilot"];
    if (run?.status === "running") wanted.push("defer_items", "finish_autopilot");
    if (run?.status === "running" && run.stage?.step === "works") wanted.push("works_report");
    if (run?.status === "paused") wanted.push("resume_autopilot");
    syncOwnedTools(pi, TOOLS, wanted);
    syncPlanTools(pi, ctx); // planning may have just started (start_autopilot without a blueprint)
  }

  function showStatus(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    if (!run || run.status === "done") {
      setStatusPart(ctx.ui, "autopilot", undefined);
      return;
    }
    const bp = readBlueprint(ctx.cwd, planPaths(ctx).blueprintPath);
    const counts = bp ? tierCounts(inScope(bp.parsed.items, run.scope)) : "";
    const time = run.budgetMinutes !== null ? `${formatMinutes(usedMinutes())} of ${formatMinutes(run.budgetMinutes)}` : `${formatMinutes(usedMinutes())} · no limit`;
    const st = run.status === "running" ? run.stage : null;
    const checking = st
      ? st.step === "works"
        ? `${st.moment} · checking how it works (${st.round}/${worksCap(ctx)})`
        : `${st.moment} · checking how it looks${st.round ? ` (${st.round})` : ""}`
      : null;
    const label = run.status === "paused" ? "paused" : checking ?? run.current ?? "";
    setStatusPart(ctx.ui, "autopilot", `autopilot: ${label} · ${counts} · ${time} · effort: ${describeEffort(effortOf(ctx))}`);
    if (checking && st) {
      emitApp(pi, ctx, {
        kind: "activity",
        phase: "checking",
        step: st.step === "works" ? "checking how it works" : "checking how it looks",
        say: st.step === "works" ? "I'm trying it the way you would, to find what's missing." : "I'm making it look better.",
        detail: checking,
      });
    }
  }

  // ---------- marks: owned by the extension ----------

  /**
   * Make the file's marks say what evidence said. Edits to marks — by the model or the
   * user — are rewritten; items added during the run start open.
   */
  function reconcile(ctx: ExtensionContext): { text: string; items: BlueprintItem[] } | null {
    const rel = planPaths(ctx).blueprintPath;
    const bp = readBlueprint(ctx.cwd, rel);
    if (!bp || !run) return bp ? { text: bp.text, items: bp.parsed.items } : null;
    let text = bp.text;
    for (const item of bp.parsed.items) {
      const want = run.marks[item.id] ?? { mark: " " as Mark };
      if (!run.marks[item.id]) run.marks[item.id] = want;
      const noteNow = item.fields.blocked ?? item.fields.deferred;
      if (item.mark !== want.mark || (want.note && noteNow !== want.note)) text = setMark(text, item.id, want.mark, want.note);
    }
    if (text !== bp.text) writeBlueprint(ctx.cwd, rel, text);
    const parsed = text === bp.text ? bp.parsed : readBlueprint(ctx.cwd, rel)!.parsed;
    return { text, items: parsed.items };
  }

  /**
   * Items left in progress (~) by an earlier run, a pause or a restart may already be built —
   * the run just never had a turn to prove them (another gate kept the follow-up). Prove them
   * first, so finished work is recorded instead of being briefed again from scratch.
   */
  async function settleStarted(ctx: ExtensionContext, items: BlueprintItem[]): Promise<string[]> {
    if (!run || drafting(ctx)) return []; // a draft does not prove: the brief says finish what is there
    const done: string[] = [];
    for (const item of inScope(items, run.scope).filter((i) => i.mark === "~")) {
      const proof = await proveItem(ctx.cwd, item, ctx.signal);
      if (!proof.ok) continue;
      mark(ctx, item.id, "x");
      run.attempts[item.id] = 0;
      run.finished += 1;
      done.push(item.id);
    }
    if (done.length) notify(ctx, `Autopilot: ${done.join(", ")} already built — evidence passes, marked done.`);
    return done;
  }

  function mark(ctx: ExtensionContext, id: string, m: Mark, note?: string) {
    if (!run) return;
    run.marks[id] = note ? { mark: m, note } : { mark: m };
    const rel = planPaths(ctx).blueprintPath;
    const bp = readBlueprint(ctx.cwd, rel);
    if (bp) writeBlueprint(ctx.cwd, rel, setMark(bp.text, id, m, note));
  }

  function openInRun(items: BlueprintItem[]): BlueprintItem[] {
    if (!run) return [];
    const manual = new Set(run.manualBuilt);
    return inScope(items, run.scope).filter((i) => i.mark === " " || (i.mark === "~" && !manual.has(i.id)));
  }

  /** The item in progress, else the first open one in blueprint order. */
  function pickNext(items: BlueprintItem[]): BlueprintItem | undefined {
    const open = openInRun(items);
    return open.find((i) => i.mark === "~") ?? open[0];
  }

  // ---------- briefs ----------

  /** The item's moment and the source's own words — so it is built as meant, not as paraphrased. */
  function planContext(ctx: ExtensionContext, item: BlueprintItem, text: string): string {
    const points = readPoints(ctx.cwd, planPaths(ctx).blueprintPath)?.points ?? [];
    return itemContext(item, parseExperience(text), points);
  }

  /**
   * The moment being checked: re-prove its items after a round of changes, then the next
   * how-it-works round, then how-it-looks passes (polish, at the run's level), then done.
   * "sent": a follow-up is queued. "open": some of its items are open again — they are built
   * first, and the stage continues after. "done": the moment is finished.
   */
  async function continueStage(
    ctx: ExtensionContext,
    r: RunState,
    planConfig: ReturnType<typeof loadPlanConfig>,
    status: { step(text: string): void },
  ): Promise<"sent" | "open" | "done" | "aborted"> {
    const st = r.stage!;
    const items = () => (momentContext(ctx.cwd, planConfig, st.moment)?.items ?? []).filter((i) => i.mark !== "-");
    const built = (i: BlueprintItem) => i.mark === "x" || r.manualBuilt.includes(i.id);
    if (items().length === 0) {
      r.stage = null;
      saveRun(ctx);
      return "done";
    }
    if (!items().every(built)) return "open";
    if (st.reprove) {
      st.reprove = false;
      const broken: string[] = [];
      for (const it of items().filter((i) => i.mark === "x" && !isUnchecked(i.id))) {
        status.step(`re-proving ${it.id}`);
        const again = await proveItem(ctx.cwd, it, ctx.signal);
        if (ctx.signal?.aborted) return "aborted";
        if (!again.ok && !again.manual) {
          mark(ctx, it.id, " ");
          broken.push(it.id);
        }
      }
      saveRun(ctx);
      if (broken.length) {
        notify(ctx, `Autopilot: ${broken.join(", ")} stopped passing after checking ${st.moment} — rebuilding ${broken.length === 1 ? "it" : "them"}.`, "warning");
        return "open";
      }
    }
    const c = momentContext(ctx.cwd, planConfig, st.moment)!;
    if (st.step === "works") {
      const ledger = r.works?.[st.moment];
      // Another round only when the last one was reported and named something to fix.
      if (ledger && ledger.rounds >= st.round && !ledger.settled && st.round < worksCap(ctx)) {
        if (!tryClaimGate("autopilot")) return "sent";
        st.round += 1;
        st.reprove = true;
        saveRun(ctx);
        syncTools(ctx);
        showStatus(ctx);
        markBrief(ctx);
        const open = ledger.gaps.filter((g) => g.state === "fixing");
        sendNext(ctx, buildWorksPrompt(c.moment, c.items, st.round, worksCap(ctx), open));
        return "sent";
      }
      st.step = "looks";
      st.round = 0;
      saveRun(ctx);
      syncTools(ctx);
    }
    const level = looksLevel(effortOf(ctx).looks);
    if (loadPolishConfig(ctx.cwd).passes[level] > 0) {
      status.step(`how ${st.moment} looks`);
      showStatus(ctx);
      const looks = await runLooks(ctx, { moment: st.moment, level });
      if (ctx.signal?.aborted) return "aborted";
      if (looks) r.looksRaw = looks.raw;
      if (looks?.queued) {
        if (looks.message) sendNext(ctx, looks.message);
        st.round += 1;
        st.reprove = true;
        r.looksPasses = (r.looksPasses ?? 0) + 1;
        saveRun(ctx);
        showStatus(ctx);
        markBrief(ctx);
        return "sent";
      }
    }
    r.stage = null;
    saveRun(ctx);
    syncTools(ctx);
    showStatus(ctx);
    if (r.checkpoints) {
      const done = await commitCheckpoint(ctx.cwd, `autopilot ${st.moment}: checked how it works and how it looks`);
      if (done.ok) r.commits.push({ id: st.moment, sha: done.out, blocked: false });
      saveRun(ctx);
    }
    return "done";
  }

  async function sendBrief(
    ctx: ExtensionContext,
    item: BlueprintItem,
    items: BlueprintItem[],
    text: string,
    opts: { resumed?: boolean; startedBefore?: boolean } = {},
  ) {
    if (!run) return;
    const isSpec = !/^(verify|manual)$/i.test(item.proves.trim()) && item.proves.trim() !== "";
    const refs = refImagesFor(ctx.cwd, text, item.id);
    const brief = buildBrief({
      item,
      specPath: isSpec ? resolveSpecPath(ctx.cwd, item.proves) : null,
      summary: formatSummary(items, run.scope),
      progress: tierCounts(inScope(items, run.scope)),
      timeNote: timeNote(),
      attempt: (run.attempts[item.id] ?? 0) + 1,
      maxAttempts: cfg(ctx).itemAttempts,
      refs: refs.map((r) => path.relative(ctx.cwd, r).replace(/\\/g, "/")),
      resumed: opts.resumed,
      startedBefore: opts.startedBefore,
      context: planContext(ctx, item, text),
      works: casesBrief(item, effortOf(ctx).works),
      draft: drafting(ctx),
    });
    markBrief(ctx);
    if (refs.length === 0) {
      sendNext(ctx, brief);
      return;
    }
    const { images, paths } = await loadVisionImages(refs, loadScenariosConfig(ctx.cwd));
    sendNext(ctx, images.length ? await presentVisionToSession(ctx, brief, images, paths) : brief);
  }

  function timeNote(): string {
    if (!run) return "";
    if (run.budgetMinutes === null) return `${formatMinutes(usedMinutes())} used`;
    return `${formatMinutes(Math.max(0, run.budgetMinutes - usedMinutes()))} left of ${formatMinutes(run.budgetMinutes)}`;
  }

  // ---------- start / stop ----------

  function scopeCounts(items: BlueprintItem[]) {
    return {
      v1: items.filter((i) => i.tier === "v1").length,
      v2: items.filter((i) => i.tier === "v2").length,
      later: items.filter((i) => i.tier === "later").length,
    };
  }

  /**
   * A run works through the gates; playtest mode hides them and hands over every change, so
   * starting or resuming ends it. A Draft run has no checks either, but hands over only at the end.
   */
  function leavePlaytest(ctx: ExtensionContext) {
    const was = turnOffPlaytest();
    syncDraft(ctx);
    if (!was) return;
    notify(
      ctx,
      drafting(ctx)
        ? "Playtest mode off while the draft is built — it comes back on at the end, for you to try it."
        : "Playtest mode off — autopilot works with the checks. /playtest on again after the run.",
    );
  }

  /** Strict guard mode cannot ask anyone during a run: the user confirms it is paused for the run. */
  async function confirmStrictPause(ctx: ExtensionContext): Promise<boolean> {
    if (!strictOn() || !ctx.hasUI) return true;
    return askConfirm(pi, ctx, "Strict mode pauses during autopilot", STRICT_PAUSE_NOTE, {
      say: "While I build on my own, I can't stop to ask you before each change. Is that OK for this run?",
      why: "The usual safety rules still apply, and everything I run is written down. Asking first comes back after the run.",
      yes: "That's OK",
      no: "Keep asking me",
    });
  }

  type ResumeOutcome =
    | { resumed: true; item: BlueprintItem; items: BlueprintItem[]; text: string; startedBefore: boolean }
    | { resumed: false; reason: string; done?: boolean };

  /** Continue a paused run: the same for /autopilot resume and the resume_autopilot tool. */
  async function resumeRun(ctx: ExtensionContext): Promise<ResumeOutcome> {
    run = run ?? loadRun(ctx.cwd);
    if (!run || run.status === "done") return { resumed: false, reason: "Nothing to resume. /autopilot starts a new run." };
    if (run.status === "running") return { resumed: false, reason: `Autopilot is already running (current item ${run.current ?? "—"}).` };
    if (run.checkpoints && (await currentBranch(ctx.cwd)) !== run.checkpoints.branch) {
      const sw = await git(ctx.cwd, ["switch", run.checkpoints.branch]);
      if (!sw.ok) return { resumed: false, reason: `Switch to ${run.checkpoints.branch} first (git switch failed: ${sw.out.slice(0, 200)}).` };
    }
    if (!(await confirmStrictPause(ctx))) {
      return { resumed: false, reason: "Autopilot not resumed: strict mode stays on. /guard strict off, or confirm the pause, to resume." };
    }
    run.status = "running";
    run.stopReason = undefined;
    run.stalls = 0;
    segmentStart = Date.now();
    leavePlaytest(ctx);
    const before = reconcile(ctx);
    if (before) await settleStarted(ctx, before.items);
    const state = reconcile(ctx);
    const next = state ? pickNext(state.items) : undefined;
    if (!state || !next) {
      stopRun(ctx, "done", "scope complete", state?.items);
      return { resumed: false, done: true, reason: "Every item in this run is done — nothing left to build." };
    }
    run.current = next.id;
    const startedBefore = next.mark === "~";
    if (!startedBefore) mark(ctx, next.id, "~");
    saveRun(ctx);
    syncTools(ctx);
    showStatus(ctx);
    const fresh = reconcile(ctx)!;
    return { resumed: true, item: fresh.items.find((i) => i.id === next.id) ?? next, items: fresh.items, text: fresh.text, startedBefore };
  }

  type StartOutcome ={ started: true; first: BlueprintItem | null; note: string; startedBefore: boolean } | { started: false; reason: string; disable?: boolean };

  /** The Effort question: one level for both sides, or each side on its own. */
  async function askEffort(ctx: ExtensionContext, preset: Effort): Promise<RunEffort | null> {
    const order = [preset, ...EFFORTS.filter((e) => e !== preset)];
    const option = (e: Effort) => ({ value: EFFORT_OPTIONS[e], label: EFFORT_OPTIONS[e], id: e });
    const pick = await askSelect(pi, ctx, "Effort", [...order.map(option), { value: SET_EACH, label: "Choose how it looks and how it works separately", id: "each" }], {
      say: "How much effort should I put in?",
      why: "More effort means I also try it the way you would and fix what's missing, and spend longer on how it looks. It takes longer.",
    });
    if (!pick) return null;
    if (pick !== SET_EACH) {
      const e = effortFromOption(pick) ?? preset;
      return { looks: e, works: e };
    }
    const sides = order.filter((e) => SIDE_EFFORTS.includes(e));
    const side = async (title: string, say: string): Promise<Effort | null> =>
      effortFromOption(await askSelect(pi, ctx, title, sides.map(option), { say, why: "" }));
    const looks = await side("How it looks", "How much effort on how it looks?");
    if (!looks) return null;
    const works = await side("How it works", "How much effort on making it work the way a person expects?");
    if (!works) return null;
    return { looks, works };
  }

  /** Approval dialog (or headless defaults), checkpoints setup, run state. */
  async function approveAndStart(ctx: ExtensionContext, goalHint: string, scopeHint?: AutopilotScope): Promise<StartOutcome> {
    const config = cfg(ctx);
    const bp = readBlueprint(ctx.cwd, planPaths(ctx).blueprintPath)!;
    const items = bp.parsed.items;
    const counts = scopeCounts(items);
    const goal = bp.parsed.goal || goalHint;

    let checkpointsOn = config.checkpoints && (await gitAvailable(ctx.cwd));
    const repo = checkpointsOn && (await isRepo(ctx.cwd));
    const dirty = repo ? await dirtyCount(ctx.cwd) : 0;
    const slug = slugify(goal);

    let scope: AutopilotScope = scopeHint ?? config.defaultScope;
    let budget: number | null = null;
    // Asked once here; headless and worker runs take the configured default.
    let effort: RunEffort = { looks: config.effort, works: config.effort };

    if (ctx.hasUI) {
      const cpLine = !checkpointsOn
        ? "Checkpoints: off"
        : repo
          ? `Checkpoints: commit per item on branch autopilot/${slug}${dirty > 0 ? ` — your ${dirty} uncommitted file(s) become its starting point` : ""}`
          : "Checkpoints: this folder is not a git repository — you will be asked";
      const title =
        `Autopilot — build "${goal}" to spec\n` +
        `Blueprint: ${planPaths(ctx).blueprintPath} · v1: ${counts.v1} · v2: ${counts.v2} · later: ${counts.later}\n` +
        `${formatCoverage(checkPlan(ctx.cwd, loadPlanConfig(ctx.cwd)).coverage)}\n${cpLine}`;
      const START = "Start";
      const NEVER = "Don't offer again this session";
      const parts = counts.v1 + counts.v2 + counts.later;
      const pick = await askSelect(
        pi,
        ctx,
        title,
        [
          { value: START, label: "Start building", id: "start" },
          { value: "Not now", label: "Not now", id: "not-now" },
          { value: NEVER, label: "Don't offer it again in this conversation", id: "never" },
        ],
        {
          // The goal line is written for the plan (often technical), so it stays in detail.
          say: "The plan is ready. Shall I build it on my own?",
          why:
            `It has ${parts} part${parts === 1 ? "" : "s"}. I build one at a time and check each one works before I go on. ` +
            (checkpointsOn && repo ? "After each part I keep a save point, so you can undo any of it." : "You don't need to stay."),
        },
      );
      if (pick === NEVER) return { started: false, reason: "The user turned autopilot off for this session.", disable: true };
      if (pick !== START) return { started: false, reason: "The user declined autopilot for now." };
      if (!(await confirmStrictPause(ctx))) {
        return { started: false, reason: "The user keeps strict guard mode on, which needs them to answer every command, so autopilot did not start." };
      }

      if (counts.v2 + counts.later > 0) {
        const opts = [`v1 only (${counts.v1} items)`, ...(counts.v2 ? [`v1 + v2 (${counts.v1 + counts.v2})`] : []), `everything (${items.length})`];
        const preselect = scope === "all" ? opts.length - 1 : scope === "v2" && counts.v2 ? 1 : 0;
        const plainScope = (o: string) =>
          o.startsWith("v1 only")
            ? { label: `The first version (${counts.v1} parts)`, id: "v1" }
            : o.startsWith("v1 + v2")
              ? { label: `The first and second version (${counts.v1 + counts.v2} parts)`, id: "v2" }
              : { label: `Everything (${items.length} parts)`, id: "all" };
        const s = await askSelect(
          pi,
          ctx,
          "Scope for this run",
          [opts[preselect]!, ...opts.filter((_, i) => i !== preselect)].map((o) => ({ value: o, ...plainScope(o) })),
          { say: "How much should I build now?", why: "The first version is the smallest thing you can already use. The rest can come later." },
        );
        if (!s) return { started: false, reason: "The user declined autopilot for now." };
        scope = s.startsWith("v1 only") ? "v1" : s.startsWith("v1 + v2") ? "v2" : "all";
      } else {
        scope = "v1";
      }

      const b = await askSelect(
        pi,
        ctx,
        "Time budget",
        [
          { value: "No time limit", label: "As long as it needs", id: "none" },
          { value: "1 hour", label: "1 hour", id: "1h" },
          { value: "2 hours", label: "2 hours", id: "2h" },
          { value: "3 hours", label: "3 hours", id: "3h" },
          { value: "Custom…", label: "Let me choose", id: "custom" },
        ],
        { say: "How long can I take?", why: "If time runs short, I finish the most useful parts and leave the rest for later." },
      );
      if (!b) return { started: false, reason: "The user declined autopilot for now." };
      if (b === "Custom…") {
        const raw = await askInput(pi, ctx, "Budget (e.g. 90, 90m, 1.5h, 2:30)", "90m", {
          say: "How long can I take?",
          why: "For example 90m, 1.5h or 2:30.",
        });
        const parsed = parseBudget(raw);
        budget = parsed === "invalid" ? null : parsed;
      } else {
        budget = b === "No time limit" ? null : Number(b[0]) * 60;
      }

      const chosen = await askEffort(ctx, config.effort);
      if (!chosen) return { started: false, reason: "The user declined autopilot for now." };
      effort = chosen;

      if (checkpointsOn && !repo) {
        const ok = await askConfirm(
          pi,
          ctx,
          "Autopilot checkpoints",
          "This folder isn't a git repository. Initialize one so each item can be checkpointed (and rolled back)?",
          {
            say: "Shall I keep a save point after each part?",
            why: "This folder doesn't keep a history yet. Saying yes sets one up, so you can undo any part later.",
            yes: "Yes, keep save points",
            no: "No",
          },
        );
        if (ok) {
          const init = await initRepo(ctx.cwd);
          if (!init.ok) {
            checkpointsOn = false;
            persistProjectConfig(ctx.cwd, { checkpoints: false });
            configCache = null;
            notify(ctx, `Autopilot: git init failed — checkpoints off for this project.\n${init.out.slice(0, 300)}`, "warning");
          }
        } else {
          checkpointsOn = false;
          persistProjectConfig(ctx.cwd, { checkpoints: false });
          configCache = null;
        }
      }
    } else if (checkpointsOn && !repo) {
      checkpointsOn = false; // headless: never git-init unasked
    }

    let checkpoints: RunState["checkpoints"] = null;
    if (checkpointsOn) {
      const started = await startRunBranch(ctx.cwd, slug);
      if (started.ok) checkpoints = started.run;
      else notify(ctx, `Autopilot: could not create the run branch — checkpoints off for this run.\n${started.error.slice(0, 300)}`, "warning");
    }

    const marks: RunState["marks"] = {};
    for (const it of items) {
      const note = it.fields.blocked ?? it.fields.deferred;
      marks[it.id] = note ? { mark: it.mark, note } : { mark: it.mark };
    }
    run = {
      status: "running",
      goal,
      scope,
      budgetMinutes: budget,
      usedMs: 0,
      checkpoints,
      commits: [],
      attempts: {},
      marks,
      manualBuilt: [],
      current: null,
      stalls: 0,
      finished: 0,
      replanAt: -1,
      startedAt: new Date().toISOString(),
      effort,
    };
    segmentStart = Date.now();
    finishRequested = false;
    setPlanning(false);
    leavePlaytest(ctx);
    // The blueprint decided what done means; let the scenarios gate (journeys) agree.
    if (bp.parsed.bar && loadScenariosConfig(ctx.cwd).bar === "unset") persistResultBar(ctx.cwd, bp.parsed.bar);
    await settleStarted(ctx, items);
    const first = pickNext(reconcile(ctx)?.items ?? items) ?? null;
    const startedBefore = first?.mark === "~";
    if (first) {
      run.current = first.id;
      mark(ctx, first.id, "~");
    }
    saveRun(ctx);
    syncTools(ctx);
    showStatus(ctx);
    const note =
      `Autopilot started: scope ${scope}, ${budget !== null ? `budget ${formatMinutes(budget)}` : "no time limit"}, effort ${describeEffort(effort)}, ` +
      `${checkpoints ? `checkpoints on ${checkpoints.branch}` : "no checkpoints"}.`;
    notify(ctx, `${note} Esc or /autopilot pause stops it.`);
    return { started: true, first, note, startedBefore };
  }

  function report(ctx: ExtensionContext, items: BlueprintItem[]): string {
    if (!run) return "";
    const scoped = inScope(items, run.scope);
    const by = (m: Mark) => scoped.filter((i) => i.mark === m);
    const lines = [
      `Autopilot ${run.status === "done" ? "finished" : "stopped"}${run.stopReason ? ` — ${run.stopReason}` : ""} · ${formatMinutes(usedMinutes())} used`,
      `Done: ${by("x").map((i) => i.id).join(", ") || "none"}`,
    ];
    const blocked = by("!");
    if (blocked.length) lines.push(`Blocked: ${blocked.map((i) => `${i.id} (${i.fields.blocked ?? "?"})`).join("; ")}`);
    const deferred = by("-");
    if (deferred.length) lines.push(`Deferred: ${deferred.map((i) => `${i.id} (${i.fields.deferred ?? "?"})`).join("; ")}`);
    if (run.manualBuilt.length) lines.push(`Needs you (manual check): ${run.manualBuilt.join(", ")}`);
    lines.push(`Effort: ${describeEffort(effortOf(ctx))}`);
    const unchecked = (run.unchecked ?? []).filter((id) => by("x").some((i) => i.id === id));
    if (unchecked.length) lines.push(`Not checked (built as a draft): ${unchecked.join(", ")}`);
    lines.push(...worksSummary(run.works));
    if (run.looksPasses) {
      lines.push(`How it looks: ${run.looksPasses} design pass(es)${run.looksRaw?.length ? ` · still to improve: ${run.looksRaw.join(", ")}` : ""}`);
    }
    const open = openInRun(items);
    if (open.length) lines.push(`Still open: ${open.map((i) => i.id).join(", ")} — /autopilot resume continues`);
    const bp = readBlueprint(ctx.cwd, planPaths(ctx).blueprintPath);
    const assumptions = bp?.text.match(/^\s*-\s+A-\d+.*$/gm) ?? [];
    if (assumptions.length) lines.push(`Assumptions made: ${assumptions.length} (see ## Assumptions in the blueprint)`);
    if (run.checkpoints) lines.push(`Checkpoints: branch ${run.checkpoints.branch} (started from ${run.checkpoints.from}); /autopilot rollback <id> undoes from an item on`);
    return lines.join("\n");
  }

  function stopRun(ctx: ExtensionContext, status: "paused" | "done", reason: string, items?: BlueprintItem[]) {
    if (!run) return;
    closeSegment();
    run.status = status;
    run.stopReason = reason;
    finishRequested = false;
    setDraftRun(false);
    saveRun(ctx);
    syncTools(ctx);
    showStatus(ctx);
    const its = items ?? readBlueprint(ctx.cwd, planPaths(ctx).blueprintPath)?.parsed.items ?? [];
    notify(ctx, report(ctx, its), status === "done" ? "info" : "warning");
  }

  async function checkpoint(ctx: ExtensionContext, item: BlueprintItem, blocked: boolean) {
    if (!run?.checkpoints) return;
    const msg = `autopilot ${item.id}${blocked ? " (blocked)" : ""}: ${item.title.slice(0, 70)}`;
    const r = await commitCheckpoint(ctx.cwd, msg);
    if (r.ok) run.commits.push({ id: item.id, sha: r.out, blocked });
    else notify(ctx, `Autopilot: checkpoint commit for ${item.id} failed — ${r.out.slice(0, 200)}`, "warning");
  }

  // ---------- events ----------

  pi.on("session_start", async (_event, ctx) => {
    configCache = null;
    setPlanning(false);
    setDraftRun(false);
    run = loadRun(ctx.cwd);
    if (run?.status === "running") {
      // pi restarted mid-run: never resume on our own.
      run.status = "paused";
      run.stopReason = "session restarted";
      saveRun(ctx);
      notify(ctx, `Autopilot: a run on "${run.goal}" was interrupted and is paused — say "resume autopilot" (or /autopilot resume) to continue it, /autopilot status shows where it is.`);
    }
    syncTools(ctx);
    showStatus(ctx);
  });

  /** The last autopilot message sent, to drop a second identical one (see the input handler). */
  let lastSent: { text: string; at: number } | null = null;

  pi.on("input", async (event, ctx) => {
    configCache = null;
    syncTools(ctx);
    // The same brief sent twice reached the model twice: one wasted turn on an item already
    // built, and the real next brief left waiting behind it. A second identical autopilot
    // message within minutes carries nothing new — drop it, and note it in the session.
    if (event.source !== "extension" || !event.text.startsWith("AUTOPILOT")) return;
    const now = Date.now();
    if (lastSent && lastSent.text === event.text && now - lastSent.at < DUPLICATE_WINDOW_MS) {
      pi.appendEntry(BRIEF_ENTRY, { dropped: true, head: event.text.slice(0, 80), at: now });
      return { action: "handled" as const };
    }
    lastSent = { text: event.text, at: now };
    pi.appendEntry(BRIEF_ENTRY, { head: event.text.slice(0, 80), at: now, idle: ctx.isIdle() });
  });

  pi.on("agent_start", async () => {
    abortPending = false; // a continuation (or a new prompt) is running: not an Esc
  });

  // A session too large to compact makes every next turn fail the same way: nudging would
  // only grow it, and the items would be blocked for "no progress" that was never theirs.
  pi.on("session_compact_failed", async (event, ctx) => {
    if (event.aborted || run?.status !== "running") return;
    stopRun(ctx, "paused", `compaction failed — the session is too large (${(event.errorMessage ?? "").slice(0, 120)})`);
  });

  /**
   * The next message of the run (brief, retry, nudge, check). Sent once Pi has settled, as a
   * fresh prompt — not queued as a follow-up from agent_end: in the terminal, Pi 1.8 left such a
   * follow-up in the queue with the run over ("Follow-up: AUTOPILOT — next item …" and nothing
   * happening). When Pi is already idle (a command), it goes out now.
   */
  type Outgoing = Parameters<typeof pi.sendUserMessage>[0];
  let nextMessage: Outgoing | null = null;
  /** The next message goes out even though the run is over (a Draft run's last turn). */
  let afterRun = false;

  function sendNext(ctx: ExtensionContext, content: Outgoing, opts: { afterRun?: boolean } = {}) {
    if (ctx.isIdle()) {
      pi.sendUserMessage(content);
      return;
    }
    nextMessage = content;
    afterRun = Boolean(opts.afterRun);
  }

  pi.on("agent_settled", async (event, ctx) => {
    const next = nextMessage;
    const evenIfOver = afterRun;
    nextMessage = null;
    afterRun = false;
    if (abortPending) {
      abortPending = false;
      if (run?.status === "running") stopRun(ctx, "paused", "stopped with Esc");
      return;
    }
    if (!next || event.aborted || (run?.status !== "running" && !evenIfOver)) return;
    pi.sendUserMessage(next);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (run?.status === "paused" && available(ctx)) {
      return { systemPrompt: `${event.systemPrompt}\n\n${pausedNote(run.stopReason, run.current)}` };
    }
    if (!run || run.status !== "running") return;
    // A user message during a run is steering: follow it, the run continues after.
    return {
      systemPrompt:
        `${event.systemPrompt}\n\nAUTOPILOT is running (blueprint ${planPaths(ctx).blueprintPath}, current item ${run.current ?? "—"}). A message from the user is steering — follow it, then continue the current item. Do not change the [ ] marks in the blueprint.` +
        (drafting(ctx) ? " This is a DRAFT run: build each item quickly, with no tests, specs or checks; the user tries it all at the end." : ""),
    };
  });

  pi.on("tool_result", async (event, ctx) => {
    if (!isEditTool(event.toolName) || event.isError) return;
    const p = projectEditPath(event.input, ctx.cwd);
    if (!p) return;
    // Notes in the blueprint (assumptions, references) are not progress on the item.
    const planDir = path.resolve(ctx.cwd, path.dirname(planPaths(ctx).blueprintPath));
    const rel = path.relative(planDir, path.resolve(ctx.cwd, p));
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) return;
    editSerial += 1;
  });

  pi.on("agent_end", async (_event, ctx) => {
    if (!run || run.status !== "running") return;
    if (ctx.signal?.aborted) {
      abortPending = true; // decided at agent_settled
      return;
    }
    if (isGateClaimed()) return; // a checking gate owns this turn's follow-up
    const config = cfg(ctx);

    await withGateWorkingMessage(ctx, "Autopilot — inference idle", async (status) => {
      let state = reconcile(ctx);
      if (!state) {
        stopRun(ctx, "paused", `blueprint ${planPaths(ctx).blueprintPath} is missing`);
        return;
      }
      const r = run!;

      // 1. The item being built: prove it.
      if (r.current) {
        const item = state.items.find((i) => i.id === r.current);
        if (!item || item.mark === "-") {
          r.current = null; // deleted or deferred while building
        } else {
          // Prove even when no edit tool ran: files changed through bash, or work an earlier
          // item already did, count as soon as the evidence passes.
          const edited = workedSinceBrief(ctx);
          const draft = drafting(ctx);
          let proof: ProofResult;
          if (draft) {
            // Draft: done when the model says so — it stopped after working on the item, or
            // stopped a second time with nothing left to change (the nudge says that counts).
            proof = { ok: edited || r.stalls > 0, report: "" };
          } else {
            status.step(`proving ${item.id}`);
            proof = await proveItem(ctx.cwd, item, ctx.signal, (t) => status.step(t));
            if (ctx.signal?.aborted) return;
            // Effort Best/Ultra: an item a person uses names the deeper cases its spec tests.
            const missingCases = proof.ok ? casesGate(item, effortOf(ctx).works) : null;
            if (missingCases) proof = { ok: false, report: missingCases };
          }
          // Safety ceiling: one item that has run the whole budget and half again is not
          // going to land. Block it; the budget check below then stops the run cleanly.
          const overCeiling = r.budgetMinutes !== null && usedMinutes() > r.budgetMinutes * config.budgetCeiling;
          if (!proof.ok && !proof.manual && overCeiling) {
            r.stalls = 0;
            mark(ctx, item.id, "!", `ran past the time budget (${formatMinutes(usedMinutes())} of ${formatMinutes(r.budgetMinutes!)})`);
            await checkpoint(ctx, item, true);
            r.current = null;
            r.finished += 1;
            notify(ctx, `Autopilot: ${item.id} blocked — it ran past ${config.budgetCeiling}× the time budget without its evidence passing.`, "warning");
          } else if (!edited && !proof.ok) {
            r.stalls += 1;
            if (r.stalls < config.stallStops) {
              saveRun(ctx);
              if (!tryClaimGate("autopilot")) return;
              markBrief(ctx);
              sendNext(
                ctx,
                draft ? buildDraftStallNudge(item, r.stalls, config.stallStops) : buildStallNudge(item, r.stalls, config.stallStops, proof.manual ? null : proof.report),
              );
              return;
            }
            // One stuck item must not end an unattended run: block it and move on. Several in a
            // row is the model or its server, not the item — then pause.
            r.stalledInRow = (r.stalledInRow ?? 0) + 1;
            mark(ctx, item.id, "!", `no progress after ${r.stalls} stops`);
            await checkpoint(ctx, item, true);
            r.current = null;
            r.finished += 1;
            r.stalls = 0;
            if (r.stalledInRow >= STALLED_ITEMS_BEFORE_PAUSE) {
              stopRun(ctx, "paused", `no progress on ${r.stalledInRow} items in a row (last: ${item.id})`, reconcile(ctx)?.items);
              return;
            }
            notify(ctx, `Autopilot: ${item.id} blocked — no progress after ${config.stallStops} stops. Moving on.`, "warning");
          } else if (proof.manual) {
            r.stalls = 0;
            r.stalledInRow = 0;
            if (!r.manualBuilt.includes(item.id)) r.manualBuilt.push(item.id);
            await checkpoint(ctx, item, false);
            r.current = null;
            r.finished += 1;
          } else if (proof.ok) {
            r.stalls = 0;
            r.stalledInRow = 0;
            mark(ctx, item.id, "x");
            r.attempts[item.id] = 0;
            // A draft item is done on the model's word; one proven later is checked after all.
            r.unchecked = (r.unchecked ?? []).filter((id) => id !== item.id);
            if (draft) r.unchecked.push(item.id);
            await checkpoint(ctx, item, false);
            r.current = null;
            r.finished += 1;
            notify(ctx, draft ? `Autopilot: ${item.id} built (draft, not checked).` : `Autopilot: ${item.id} done.`);
          } else {
            r.stalls = 0;
            r.stalledInRow = 0;
            r.attempts[item.id] = (r.attempts[item.id] ?? 0) + 1;
            const attempt = r.attempts[item.id]!;
            if (attempt >= config.itemAttempts) {
              const why = proof.report.split(/\r?\n/).find((l) => /fail|error|missing|timed out/i.test(l))?.trim() ?? "evidence kept failing";
              mark(ctx, item.id, "!", why.slice(0, 140));
              await checkpoint(ctx, item, true);
              r.current = null;
              r.finished += 1;
              notify(ctx, `Autopilot: ${item.id} blocked after ${attempt} attempts — moving on.`, "warning");
            } else {
              saveRun(ctx);
              if (!tryClaimGate("autopilot")) return;
              markBrief(ctx);
              sendNext(ctx, buildRetry(item, proof.report, attempt + 1, config.itemAttempts));
              return;
            }
          }
          saveRun(ctx);
          state = reconcile(ctx)!;
        }
      }

      // 1b. Moments (DESIGN 7a): when all of a moment's items are built, check it as a whole —
      // as planned (moment check), as a real user expects (how it works), then how it looks.
      const planConfig = loadPlanConfig(ctx.cwd);
      if (drafting(ctx)) {
        // Draft: no moment checks. Completed moments count as asked, so a switch to a higher
        // effort later checks the moments built from then on, not the draft ones.
        r.stage = null;
        for (const m of pendingMoments(ctx.cwd, planConfig)) markAsked(ctx.cwd, planConfig, m.id);
      }
      if (r.stage) {
        const outcome = await continueStage(ctx, r, planConfig, status);
        if (outcome === "sent" || outcome === "aborted") return;
        state = reconcile(ctx)!;
      }
      const complete = r.stage ? undefined : pendingMoments(ctx.cwd, planConfig)[0];
      const momentCheck = complete ? momentContext(ctx.cwd, planConfig, complete.id) : null;
      if (momentCheck) {
        markAsked(ctx.cwd, planConfig, momentCheck.moment.id);
        const cap = worksCap(ctx);
        r.stage = { moment: momentCheck.moment.id, step: cap > 0 ? "works" : "looks", round: cap > 0 ? 1 : 0, reprove: true };
        saveRun(ctx);
        syncTools(ctx);
        showStatus(ctx);
        if (!tryClaimGate("autopilot")) return;
        markBrief(ctx);
        const prompt = buildMomentCheckPrompt(momentCheck.moment, momentCheck.items, momentCheck.exp, momentCheck.points, isBlind(ctx), loadVideoConfig(ctx.cwd).enabled);
        sendNext(ctx, cap > 0 ? `${prompt}${worksSection(momentCheck.moment, 1, cap)}` : prompt);
        return;
      }

      // 2. Nothing open (or the model says done): re-check every done item, then finish.
      const used = usedMinutes();
      const finished = r.finished;
      let next = pickNext(state.items);
      if (!next || finishRequested) {
        if (next) {
          finishRequested = false; // claimed done with items open: continue below
        } else if (drafting(ctx)) {
          // Draft: nothing to re-check. The run ends; one last turn starts the app (the one
          // check), then hands over in playtest mode — the user tries it from there.
          if (!tryClaimGate("autopilot")) return;
          const built = inScope(state.items, r.scope).filter((i) => i.mark === "x").map((i) => i.id);
          stopRun(ctx, "done", "draft built", state.items);
          setPlaytestSession(true);
          emitMode(pi, ctx);
          markBrief(ctx);
          sendNext(ctx, buildDraftFinish(built), { afterRun: true });
          return;
        } else {
          // Every item proven by the verify suite shares one run of it.
          let suite: ProofResult | undefined;
          for (const done of inScope(state.items, r.scope).filter((i) => i.mark === "x" && !isUnchecked(i.id))) {
            status.step(`re-checking ${done.id}`);
            const bySuite = /^verify$/i.test(done.proves.trim());
            const again = bySuite && suite ? suite : await proveItem(ctx.cwd, done, ctx.signal);
            if (ctx.signal?.aborted) return;
            if (bySuite) suite = again;
            if (again.ok || again.manual) continue;
            // An item that keeps passing when built and failing at the end is unstable (a
            // flaky spec, an item another one breaks): reopening it for ever never ends the run.
            r.reopens = r.reopens ?? {};
            const times = (r.reopens[done.id] ?? 0) + 1;
            r.reopens[done.id] = times;
            if (times > MAX_REOPENS) {
              mark(ctx, done.id, "!", `passed when built but failed the final re-check ${times} times — unstable evidence`);
              notify(ctx, `Autopilot: ${done.id} blocked — its evidence passed when built but failed the final re-check ${times} times.`, "warning");
            } else {
              mark(ctx, done.id, " ");
            }
          }
          state = reconcile(ctx)!;
          next = pickNext(state.items);
          if (!next) {
            // Product bar: every item passed, but "passes" is not "a person can use it".
            if (resultBar(ctx) === "product" && !r.playtested) {
              r.playtested = true;
              saveRun(ctx);
              if (!tryClaimGate("autopilot")) return;
              markBrief(ctx);
              const journeys = findJourneySpecs(ctx.cwd, loadScenariosConfig(ctx.cwd));
              sendNext(ctx, buildPlaytest(journeys, pi.getActiveTools().includes("play")));
              return;
            }
            stopRun(ctx, "done", "scope complete", state.items);
            return;
          }
          notify(ctx, `Autopilot: a done item no longer passes — reopened ${next.id}.`, "warning");
        }
      }

      // 3. Budget: stop at a clean boundary; re-plan when behind.
      const open = openInRun(state.items);
      const decision = budgetDecision({ usedMinutes: used, budgetMinutes: r.budgetMinutes, finished, open: open.length, replanAt: r.replanAt });
      if (decision === "stop") {
        stopRun(ctx, "paused", `time budget reached (${formatMinutes(used)} of ${formatMinutes(r.budgetMinutes!)})`, state.items);
        return;
      }
      if (decision === "replan") {
        r.replanAt = finished;
        saveRun(ctx);
        if (!tryClaimGate("autopilot")) return;
        markBrief(ctx);
        sendNext(ctx, buildReplan(r.budgetMinutes! - used, open));
        return;
      }

      // 4. Next item.
      r.current = next.id;
      if (next.mark !== "~") mark(ctx, next.id, "~");
      r.stalls = 0;
      saveRun(ctx);
      showStatus(ctx);
      if (!tryClaimGate("autopilot")) return;
      const fresh = reconcile(ctx)!;
      await sendBrief(ctx, fresh.items.find((i) => i.id === next!.id) ?? next, fresh.items, fresh.text);
    });
    showStatus(ctx);
  });

  // ---------- tools ----------

  pi.registerTool({
    name: "start_autopilot",
    label: "Start Autopilot",
    description:
      "Propose an autopilot run: the user approves once, then you work through the blueprint item by item until the chosen scope is built and proven, " +
      "without the user having to say 'continue'. Call this when the user wants the work carried through to completion on its own " +
      "(e.g. 'build it to spec and come back when it's done', 'just make the whole game'). Do not call it for ordinary single tasks. " +
      "Without a blueprint it returns instructions to write one first.",
    promptSnippet: "Autopilot: carry a build to completion (user approves)",
    parameters: Type.Object({
      goal: Type.String({ description: "One line: what is being built." }),
      scope: Type.Optional(Type.Union([Type.Literal("v1"), Type.Literal("v2"), Type.Literal("all")], { description: "Suggested scope tier." })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const config = cfg(ctx);
      if (run?.status === "running") {
        return { content: [{ type: "text", text: `Autopilot is already running (current item ${run.current ?? "—"}).` }], details: {} };
      }
      if (run?.status === "paused") {
        return {
          content: [{ type: "text", text: `An autopilot run is paused (current item ${run.current ?? "—"}). To continue it, call resume_autopilot. Only if the user wants to start over from scratch should they run /autopilot start.` }],
          details: { paused: true },
        };
      }
      const bp = readBlueprint(ctx.cwd, planPaths(ctx).blueprintPath);
      if (!bp) {
        setPlanning(true);
        syncTools(ctx);
        return {
          content: [{ type: "text", text: buildBlueprintProcedure({ blueprintPath: planPaths(ctx).blueprintPath, refsDir: planPaths(ctx).refsDir, budgetMinutes: null, imageSearch: hasImageSearch(ctx.cwd), forAutopilot: true }) }],
          details: { needsBlueprint: true },
        };
      }
      const problems = checkPlan(ctx.cwd, loadPlanConfig(ctx.cwd)).problems;
      if (problems.length > 0) {
        setPlanning(true);
        syncTools(ctx);
        return {
          content: [{ type: "text", text: `Fix the blueprint first (${planPaths(ctx).blueprintPath}), then call start_autopilot again:\n- ${problems.join("\n- ")}` }],
          details: { problems },
        };
      }
      const outcome = await approveAndStart(ctx, params.goal, params.scope);
      if (!outcome.started) {
        if (outcome.disable) {
          sessionDisabled = true;
          syncTools(ctx);
        }
        return {
          content: [{ type: "text", text: `${outcome.reason} Continue in normal mode; do not call start_autopilot again unless the user asks.` }],
          details: { started: false },
        };
      }
      if (!outcome.first) {
        stopRun(ctx, "done", "nothing open in this scope");
        return { content: [{ type: "text", text: "Every item in this scope is already done — nothing to build." }], details: { started: true } };
      }
      const state = reconcile(ctx)!;
      const item = state.items.find((i) => i.id === outcome.first!.id) ?? outcome.first;
      const isSpec = !/^(verify|manual)$/i.test(item.proves.trim());
      const refs = refImagesFor(ctx.cwd, state.text, item.id);
      const brief = buildBrief({
        item,
        specPath: isSpec ? resolveSpecPath(ctx.cwd, item.proves) : null,
        summary: formatSummary(state.items, run!.scope),
        progress: tierCounts(inScope(state.items, run!.scope)),
        timeNote: timeNote(),
        attempt: 1,
        maxAttempts: config.itemAttempts,
        refs: refs.map((r) => path.relative(ctx.cwd, r).replace(/\\/g, "/")),
        context: planContext(ctx, item, state.text),
        startedBefore: outcome.startedBefore,
        works: casesBrief(item, effortOf(ctx).works),
        draft: drafting(ctx),
      });
      markBrief(ctx);
      const text = `${outcome.note}\n\n${brief}`;
      if (refs.length === 0) return { content: [{ type: "text", text }], details: { started: true } };
      const { images, paths } = await loadVisionImages(refs, loadScenariosConfig(ctx.cwd));
      return { content: images.length ? await presentVisionToSession(ctx, text, images, paths) : [{ type: "text", text }], details: { started: true } };
    },
  });

  pi.registerTool({
    name: "resume_autopilot",
    label: "Resume Autopilot",
    description:
      "Continue the paused autopilot run (paused when Pi restarted, or by the user). Call it when the user asks to resume or continue autopilot. " +
      "The user confirms; then you get the next item's brief and autopilot proves, ticks and moves on again by itself.",
    promptSnippet: "Autopilot: continue the paused run (user confirms)",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], details: {}, isError });
      const paused = run ?? loadRun(ctx.cwd);
      if (!paused || paused.status !== "paused") return text(paused?.status === "running" ? "Autopilot is already running." : "No paused autopilot run to resume.", true);
      if (ctx.hasUI) {
        const ok = await askConfirm(pi, ctx, "Resume autopilot?", `Continue the run on "${paused.goal}" from ${paused.current ?? "the next open item"}?`, {
          say: "Shall I carry on building the plan on my own from where I stopped?",
          why: "I'll work through the remaining parts and check each one before moving on.",
          yes: "Resume",
          no: "Not now",
        });
        if (!ok) return text("The user chose not to resume autopilot now. Continue in normal mode; do not tick blueprint items yourself.");
      } else if (cfg(ctx).headless !== "allow") {
        return text("Nobody is here to confirm resuming autopilot.", true);
      }
      const r = await resumeRun(ctx);
      if (!r.resumed) return text(r.reason, !r.done);
      const config = cfg(ctx);
      const isSpec = !/^(verify|manual)$/i.test(r.item.proves.trim()) && r.item.proves.trim() !== "";
      const refs = refImagesFor(ctx.cwd, r.text, r.item.id);
      const brief = buildBrief({
        item: r.item,
        specPath: isSpec ? resolveSpecPath(ctx.cwd, r.item.proves) : null,
        summary: formatSummary(r.items, run!.scope),
        progress: tierCounts(inScope(r.items, run!.scope)),
        timeNote: timeNote(),
        attempt: (run!.attempts[r.item.id] ?? 0) + 1,
        maxAttempts: config.itemAttempts,
        refs: refs.map((x) => path.relative(ctx.cwd, x).replace(/\\/g, "/")),
        resumed: true,
        startedBefore: r.startedBefore,
        context: planContext(ctx, r.item, r.text),
        works: casesBrief(r.item, effortOf(ctx).works),
        draft: drafting(ctx),
      });
      markBrief(ctx);
      if (refs.length === 0) return { content: [{ type: "text", text: brief }], details: { resumed: true } };
      const { images, paths } = await loadVisionImages(refs, loadScenariosConfig(ctx.cwd));
      return { content: images.length ? await presentVisionToSession(ctx, brief, images, paths) : [{ type: "text", text: brief }], details: { resumed: true } };
    },
  });

  pi.registerTool({
    name: "works_report",
    label: "How it works — report",
    description:
      "Autopilot: report the how-it-works check of a moment — up to three things a real user finds missing or annoying, each as what they tried, what happened and what should happen. " +
      "seen: true only for what you saw in the running app or a spec run. Zero gaps is fine: say why in none_reason.",
    parameters: Type.Object({
      moment: Type.String({ description: "Moment id, e.g. M-03." }),
      gaps: Type.Array(
        Type.Object({
          tried: Type.String({ description: "What the person tried." }),
          happened: Type.String({ description: "What happened." }),
          should: Type.String({ description: "What should happen." }),
          seen: Type.Boolean({ description: "Seen in the running app or a spec run (not only read from the code)." }),
          new_feature: Type.Optional(Type.Boolean({ description: "A new feature, not part of this moment's purpose: it becomes a later item." })),
        }),
        { description: "Up to three." },
      ),
      none_reason: Type.Optional(Type.String({ description: "When there are no gaps: why the moment holds up, in one line." })),
      screenshot: Type.Optional(Type.String({ description: "A screenshot of the moment, for the second reviewer (Ultra)." })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], details: {}, isError });
      if (!run || run.status !== "running") return text("No autopilot run is active.", true);
      const id = params.moment.trim().toUpperCase();
      const c = momentContext(ctx.cwd, loadPlanConfig(ctx.cwd), id);
      if (!c) return text(`No moment ${params.moment} in the walkthrough.`, true);
      const gaps: WorksGap[] = params.gaps.slice(0, 3).map((g) => ({ tried: g.tried, happened: g.happened, should: g.should, seen: g.seen, newFeature: g.new_feature }));
      if (gaps.length === 0 && !params.none_reason?.trim()) return text("No gaps: say why the moment holds up in none_reason, then call works_report again.", true);
      run.works = run.works ?? {};
      const ledger = (run.works[id] = run.works[id] ?? emptyLedger());
      const result = recordRound(ledger, gaps, loadPolishConfig(ctx.cwd).maxNamings);
      let second: string[] = [];
      if (effortOf(ctx).works === "ultra") second = await secondOpinion(ctx, c, gaps, params.screenshot);
      if (second.length) ledger.settled = false; // the suggestions are checked in the next round
      saveRun(ctx);
      showStatus(ctx);
      if (ctx.hasUI) ctx.ui.notify(`How it works — ${id}: ${gaps.length} gap(s), ${result.fix.length} to fix now${second.length ? `, ${second.length} more to check` : ""}.`, "info");
      return text(roundInstructions(id, result, second));
    },
  });

  /** Ultra: another model names what the builder may have missed, when one is available. */
  async function secondOpinion(
    ctx: ExtensionContext,
    c: NonNullable<ReturnType<typeof momentContext>>,
    gaps: WorksGap[],
    screenshot: string | undefined,
  ): Promise<string[]> {
    const spec = cfg(ctx).worksCriticModel || loadPolishConfig(ctx.cwd).criticModel;
    const res = resolveCriticModel(ctx, spec);
    if (!res.model || (ctx.model && res.model.provider === ctx.model.provider && res.model.id === ctx.model.id)) return [];
    const images = screenshot && fs.existsSync(path.resolve(ctx.cwd, screenshot))
      ? (await loadVisionImages([path.resolve(ctx.cwd, screenshot)], loadScenariosConfig(ctx.cwd))).images
      : [];
    const fields = Object.entries(c.moment.fields).map(([k, v]) => `  ${k}: ${v}`).join("\n");
    const found = gaps.length ? gaps.map((g) => `  - ${g.tried} — ${g.happened} — should: ${g.should}`).join("\n") : "  (nothing)";
    const reply = await runCriticCompletion(
      ctx,
      res.model,
      SECOND_OPINION_SYSTEM,
      `Moment ${c.moment.id} ${c.moment.title}:\n${fields}\n\nThe builder already found:\n${found}`,
      images,
      ctx.signal,
    );
    return reply.ok ? parseSecondOpinion(reply.text) : [];
  }

  pi.registerTool({
    name: "defer_items",
    label: "Defer Items",
    description:
      "Autopilot: take items out of this run (they stay in the blueprint, marked deferred with your reason) — when re-planning for the time budget, " +
      "or when an item truly cannot be built here.",
    parameters: Type.Object({
      ids: Type.Array(Type.String(), { description: "Item ids, e.g. ['R-12']." }),
      reason: Type.String({ description: "One line: why." }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (!run || run.status !== "running") return { content: [{ type: "text", text: "No autopilot run is active." }], details: {}, isError: true };
      const state = reconcile(ctx);
      const done: string[] = [];
      const skipped: string[] = [];
      for (const id of params.ids) {
        const item = state?.items.find((i) => i.id === id.toUpperCase());
        if (!item || item.mark === "x" || item.mark === "!") {
          skipped.push(id);
          continue;
        }
        mark(ctx, item.id, "-", params.reason);
        if (run.current === item.id) run.current = null;
        done.push(item.id);
      }
      saveRun(ctx);
      showStatus(ctx);
      const text = `${done.length ? `Deferred ${done.join(", ")}.` : "Nothing deferred."}${skipped.length ? ` Not deferred (unknown, done or blocked): ${skipped.join(", ")}.` : ""}`;
      return { content: [{ type: "text", text }], details: { deferred: done } };
    },
  });

  pi.registerTool({
    name: "finish_autopilot",
    label: "Finish Autopilot",
    description:
      "Autopilot: say the run's scope is done. The extension checks — open items and failing evidence send you back to work. Never claim done to stop early.",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      if (!run || run.status !== "running") return { content: [{ type: "text", text: "No autopilot run is active." }], details: {}, isError: true };
      const state = reconcile(ctx);
      const open = state ? openInRun(state.items).filter((i) => i.id !== run!.current) : [];
      if (open.length > 0) return { content: [{ type: "text", text: buildFinishCheck(open, run.current ?? null) }], details: { done: false } };
      finishRequested = true;
      return {
        content: [{ type: "text", text: "Noted. When you stop, autopilot proves the current item and re-checks every done item before finishing the run." }],
        details: { done: true },
      };
    },
  });

  // ---------- commands ----------

  pi.registerCommand("autopilot", {
    description: "Autopilot — start | pause | resume | status | effort draft|basic|standard|best|ultra | rollback <id> | off [project] | on",
    handler: async (args, ctx) => {
      const config = cfg(ctx);
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "start").toLowerCase();

      if (sub === "off") {
        sessionDisabled = true;
        if (parts[1]?.toLowerCase() === "project") {
          persistProjectConfig(ctx.cwd, { enabled: false });
          configCache = null;
        }
        syncTools(ctx);
        ctx.ui.notify(parts[1]?.toLowerCase() === "project" ? "Autopilot off for this project (saved)." : "Autopilot off for this session.", "info");
        return;
      }
      if (sub === "on") {
        sessionDisabled = false;
        if (!loadConfig(ctx.cwd).enabled) persistProjectConfig(ctx.cwd, { enabled: true });
        configCache = null;
        syncTools(ctx);
        ctx.ui.notify("Autopilot available — the model offers it when you want work carried through.", "info");
        return;
      }

      if (sub === "status") {
        const r = run ?? loadRun(ctx.cwd);
        const bp = readBlueprint(ctx.cwd, planPaths(ctx).blueprintPath);
        if (!r) {
          ctx.ui.notify(bp ? `No autopilot run yet. Blueprint: ${tierCounts(bp.parsed.items)}. /autopilot starts one.` : "No blueprint and no run. /blueprint <what to build> writes one.", "info");
          return;
        }
        run = r;
        if (r.status !== "done") reconcile(ctx);
        const items = readBlueprint(ctx.cwd, planPaths(ctx).blueprintPath)?.parsed.items ?? [];
        ctx.ui.notify(`${report(ctx, items)}\n\n${formatSummary(items, r.scope)}`, "info");
        return;
      }

      if (sub === "effort") {
        const level = parts[1]?.toLowerCase();
        run = run ?? loadRun(ctx.cwd);
        if (!isEffort(level)) {
          const now = run && run.status !== "done" ? `This run: ${describeEffort(effortOf(ctx))}. ` : "";
          ctx.ui.notify(`${now}/autopilot effort ${EFFORTS.join("|")} sets both how it looks and how it works.`, "info");
          return;
        }
        if (!run || run.status === "done") {
          ctx.ui.notify(`No autopilot run to change. The Effort question at /autopilot start sets it for a new run (or "effort": "${level}" in .pi/autopilot.config.json).`, "info");
          return;
        }
        const effort: RunEffort = { looks: level, works: level };
        const wasDraft = drafting(ctx);
        run.effort = effort;
        if (level === "draft") run.stage = null; // a moment being checked is left as it is
        syncDraft(ctx);
        saveRun(ctx);
        syncTools(ctx);
        showStatus(ctx);
        const unchecked = run.unchecked?.length ?? 0;
        ctx.ui.notify(
          `Effort for this run: ${describeEffort(effort)} — from the next item (or the next check of this one).` +
            (level === "draft" && !wasDraft ? " No more checks: the items from here are built fast, and you try it at the end." : "") +
            (wasDraft && level !== "draft" && unchecked ? ` The ${unchecked} part(s) built as a draft stay unchecked; the report lists them.` : ""),
          "info",
        );
        return;
      }

      if (sub === "pause") {
        if (!run || run.status !== "running") {
          ctx.ui.notify("No autopilot run is active.", "info");
          return;
        }
        stopRun(ctx, "paused", "paused by you");
        if (!ctx.isIdle()) ctx.abort();
        return;
      }

      if (sub === "resume") {
        if (!ctx.isIdle()) {
          ctx.ui.notify("Wait until the agent is idle, then /autopilot resume.", "warning");
          return;
        }
        const r = await resumeRun(ctx);
        if (!r.resumed) {
          if (!r.done) ctx.ui.notify(r.reason, "info");
          return;
        }
        await sendBrief(ctx, r.item, r.items, r.text, { resumed: true, startedBefore: r.startedBefore });
        return;
      }

      if (sub === "rollback") {
        const id = parts[1]?.toUpperCase();
        run = run ?? loadRun(ctx.cwd);
        if (!run?.checkpoints) {
          ctx.ui.notify("This run has no checkpoints to roll back to.", "warning");
          return;
        }
        const at = id ? run.commits.findIndex((c) => c.id === id) : -1;
        if (at < 0) {
          ctx.ui.notify(`No checkpoint for ${id ?? "(no id)"}. Checkpointed: ${run.commits.map((c) => c.id).join(", ") || "none"}.`, "warning");
          return;
        }
        if (!ctx.isIdle()) {
          ctx.ui.notify("Wait until the agent is idle, then roll back.", "warning");
          return;
        }
        const undone = run.commits.slice(at).map((c) => c.id);
        const ok = await askConfirm(
          pi,
          ctx,
          "Autopilot rollback",
          `Reset ${run.checkpoints.branch} to before ${id}? This undoes: ${undone.join(", ")} (all uncommitted changes on the branch are lost too).`,
          {
            say: `Undo ${undone.length === 1 ? "this part" : `these ${undone.length} parts`} and go back to how it was before?`,
            why: "Changes made since then that weren't saved are lost too.",
            yes: "Undo",
            no: "Keep them",
          },
        );
        if (!ok) return;
        const reset = await rollbackBefore(ctx.cwd, run.checkpoints.branch, run.commits[at]!.sha);
        if (!reset.ok) {
          ctx.ui.notify(`Rollback failed: ${reset.out.slice(0, 300)}`, "error");
          return;
        }
        run.commits = run.commits.slice(0, at);
        for (const u of undone) {
          run.marks[u] = { mark: " " };
          delete run.attempts[u];
          run.manualBuilt = run.manualBuilt.filter((m) => m !== u);
          run.unchecked = run.unchecked?.filter((m) => m !== u);
        }
        run.current = null;
        if (run.status === "running") run.status = "paused";
        setDraftRun(false);
        reconcile(ctx);
        saveRun(ctx);
        showStatus(ctx);
        ctx.ui.notify(`Rolled back ${undone.join(", ")}. /autopilot resume continues from ${id}.`, "info");
        return;
      }

      if (sub === "start") {
        if (!available(ctx)) {
          ctx.ui.notify("Autopilot is off (/autopilot on).", "warning");
          return;
        }
        if (run?.status === "running") {
          ctx.ui.notify("Autopilot is already running. /autopilot status", "info");
          return;
        }
        if (!ctx.isIdle()) {
          ctx.ui.notify("Wait until the agent is idle, then /autopilot.", "warning");
          return;
        }
        const bp = readBlueprint(ctx.cwd, planPaths(ctx).blueprintPath);
        if (!bp) {
          ctx.ui.notify("No blueprint yet — /blueprint <what to build> writes one first.", "warning");
          return;
        }
        const problems = checkPlan(ctx.cwd, loadPlanConfig(ctx.cwd)).problems;
        if (problems.length > 0) {
          ctx.ui.notify(`Blueprint needs fixing first:\n- ${problems.slice(0, 8).join("\n- ")}`, "warning");
          return;
        }
        const outcome = await approveAndStart(ctx, bp.parsed.goal || "the blueprint");
        if (!outcome.started) {
          if (outcome.disable) {
            sessionDisabled = true;
            syncTools(ctx);
          }
          return;
        }
        if (!outcome.first) {
          stopRun(ctx, "done", "nothing open in this scope");
          return;
        }
        const fresh = reconcile(ctx)!;
        await sendBrief(ctx, fresh.items.find((i) => i.id === outcome.first!.id) ?? outcome.first, fresh.items, fresh.text, {
          startedBefore: outcome.startedBefore,
        });
        return;
      }

      ctx.ui.notify("Usage: /autopilot [start] | pause | resume | status | effort <level> | rollback <id> | off [project] | on", "info");
    },
  });
}
