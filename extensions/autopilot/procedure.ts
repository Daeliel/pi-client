import type { BlueprintItem } from "../plan/blueprint";
import { formatMinutes } from "../plan/procedure";
import { clipMiddle } from "../shared/output";

export { formatMinutes };

const ASSUMPTION_RULE =
  "If something is unclear, do not ask the user — choose what you would recommend, add it under `## Assumptions` as `- A-nn (R-xx): …`, and continue.";

/** The brief for one item — also the nudge after a stop. Carries the plan so it survives compaction. */
export function buildBrief(opts: {
  item: BlueprintItem;
  specPath: string | null;
  summary: string;
  progress: string;
  timeNote: string;
  attempt: number;
  maxAttempts: number;
  refs: string[];
  resumed?: boolean;
  /** The item was in progress before (an earlier run, a pause, a restart) and its evidence does not pass yet. */
  startedBefore?: boolean;
  /** The item's moment and the source's own words for what it serves (from the plan). */
  context?: string;
  /** Effort Best/Ultra: the deeper cases its spec must test (see effort.ts casesBrief). */
  works?: string;
  /** Effort Draft: no evidence — build it and stop (DESIGN 7b). */
  draft?: boolean;
}): string {
  const { item } = opts;
  if (opts.draft) return buildDraftBrief(opts);
  const evidence =
    opts.specPath !== null
      ? `Evidence: ${opts.specPath} must pass (write or extend it — it must drive the real UI/API for this item).`
      : item.proves.toLowerCase() === "verify"
        ? "Evidence: the project's verify suite (lint/build/tests) must pass, including tests you add for this item."
        : "Evidence: manual — build it; the user confirms it at the end.";
  const refs = opts.refs.length ? `\nReferences for this item (attached): ${opts.refs.join(", ")}` : "";
  const input = item.fields.input
    ? `\nThe user does it by: ${item.fields.input} — build that path, and make the spec do exactly that with real input (no app functions for the user's actions).`
    : "";
  return `AUTOPILOT${opts.resumed ? " (resumed)" : ""} — next item ${item.id}${opts.attempt > 1 ? ` (attempt ${opts.attempt}/${opts.maxAttempts})` : ""} · ${opts.progress}${opts.timeNote ? ` · ${opts.timeNote}` : ""}

${item.id}: ${item.title}${input}
${evidence}${opts.works ?? ""}${refs}${opts.context ? `\n\n${opts.context}` : ""}

${opts.startedBefore ? `${item.id} was already started earlier and its evidence does not pass yet: first look at what is already built for it, finish that — do not rebuild it from scratch.\n\n` : ""}Build ${item.id} now, then make its evidence pass. When it passes, stop: end your turn, and autopilot proves ${item.id}, commits it and gives you the next item. Do not work on other items, and do not change the [ ] marks in the blueprint — autopilot sets them from evidence. ${ASSUMPTION_RULE}

Plan (blueprint ${"order"}):
${opts.summary}`;
}

const DRAFT_RULE =
  "This is a DRAFT run: no tests, specs or checks — do not write or run any. The user tries the whole thing at the end.";

/** Effort Draft: the item, its plan context, and "build it, then stop" — nothing to prove. */
function buildDraftBrief(opts: Parameters<typeof buildBrief>[0]): string {
  const { item } = opts;
  const refs = opts.refs.length ? `
References for this item (attached): ${opts.refs.join(", ")}` : "";
  const input = item.fields.input ? `
The user does it by: ${item.fields.input} — build that path.` : "";
  return `AUTOPILOT (draft)${opts.resumed ? " (resumed)" : ""} — next item ${item.id} · ${opts.progress}${opts.timeNote ? ` · ${opts.timeNote}` : ""}

${item.id}: ${item.title}${input}${refs}${opts.context ? `

${opts.context}` : ""}

${opts.startedBefore ? `${item.id} was already started earlier: first look at what is already built for it and finish that — do not rebuild it from scratch.

` : ""}Build ${item.id} now — a working version, quickly. When it is built, stop: end your turn, and autopilot counts it done and gives you the next item. ${DRAFT_RULE} Do not work on other items, and do not change the [ ] marks in the blueprint. ${ASSUMPTION_RULE}

Plan (blueprint order):
${opts.summary}`;
}

/** Effort Draft: the model stopped without changing anything — build it, or stop again if it is already there. */
export function buildDraftStallNudge(item: BlueprintItem, stops: number, max: number): string {
  return `AUTOPILOT (draft) — you stopped without changing anything (${stops}/${max}). Continue with ${item.id}: ${item.title}. If it is already built, stop again and it counts as done. ${DRAFT_RULE} ${ASSUMPTION_RULE}`;
}

/** Effort Draft, every item built: the one check (it starts), then the hand-over in playtest mode. */
export function buildDraftFinish(built: string[]): string {
  return `AUTOPILOT (draft) — every item is built${built.length ? ` (${built.join(", ")})` : ""}. Nothing was checked along the way; one check is left before the user tries it.

1. Start the app the way the user will (open the page, run the dev server, launch the game) and make sure it starts and shows its first screen without errors. If it does not, fix it and start it again, until it does. Do not write or run tests.
2. Then call hand_over: what was built (in plain words), how to try it step by step, and what to watch — say that this is a draft and nothing was tested.

Then stop. Playtest mode is on: the user tries it and tells you what to change.`;
}

export function buildRetry(item: BlueprintItem, report: string, attempt: number, max: number): string {
  return `AUTOPILOT — ${item.id} is not proven yet (attempt ${attempt}/${max}). Fix the app or the spec so the evidence passes; do not weaken the spec to make it pass.

${report}

${ASSUMPTION_RULE}`;
}

/** `report`: why the evidence does not pass yet (null for a manual item). */
export function buildStallNudge(item: BlueprintItem, stops: number, max: number, report: string | null): string {
  const evidence = report ? `\n${item.id}'s evidence does not pass yet:\n${clipMiddle(report, 1500)}\n` : " ";
  return `AUTOPILOT — you stopped without changing anything (${stops}/${max}). Continue with ${item.id}: ${item.title}.${evidence}${ASSUMPTION_RULE} If ${item.id} truly cannot be built here, call defer_items with a one-line reason and the run moves on; at ${max} stops it is marked blocked.`;
}

export function buildReplan(minutesLeft: number, open: BlueprintItem[]): string {
  return `AUTOPILOT — behind schedule: ${formatMinutes(minutesLeft)} left, ${open.length} item(s) open in this run:
${open.map((i) => `  ${i.id} ${i.title.slice(0, 80)}`).join("\n")}

Re-plan: call defer_items for what will not fit (one-line reason each; the most valuable items stay). You may also reorder items in the blueprint. Then continue with the first open item.`;
}

/** Product bar, once before the run may finish: use it as a person would, then report. */
export function buildPlaytest(journeys: string[], playAvailable: boolean): string {
  const run = journeys.length
    ? `Run the @journey spec(s) (${journeys.join(", ")}) with run_scenarios, then`
    : "There is no @journey spec yet — write one (the main flow start to finish, real input only), run it, then";
  const look = playAvailable
    ? "go through the main flow yourself with `play`: every screen or stage, entering and leaving it, the controls on each. You are checking that a person can do it and that it makes sense — not playing well. " +
      "On each screen, also leave it alone for a second with `play` watch: {} — the measured report says whether it shakes, flickers or moves when it should not (a screenshot cannot show that)."
    : "check each screen or stage of the main flow can be reached and left through the UI.";
  return `AUTOPILOT — playtest before finishing (result bar: product). Every item passed its evidence; now check that a person can actually use what was built.

${run} ${look}

For anything a person could not do, could not understand, or that looks wrong — add an item to the current tier of the blueprint (\`- [ ] **R-nn** … · input: … · proves: …\`). Then stop: autopilot builds the new items, or finishes if you added none.`;
}

/**
 * finish_autopilot while items are still open. Marks are only set when the model stops (the
 * item is proven at the end of the turn), so a model that built ahead must stop, not keep
 * re-running checks inside one long turn waiting for a tick that cannot come.
 */
export function buildFinishCheck(open: BlueprintItem[], current: string | null = null): string {
  const list = open.map((i) => `  [${i.mark}] ${i.id} ${i.title.slice(0, 80)}`).join("\n");
  const now = current
    ? `You are building ${current}. If its work is in place, stop now: end your turn with no more tool calls. Autopilot then proves ${current}, ticks and commits it, and gives you the next item.`
    : "Stop now: end your turn with no more tool calls. Autopilot then gives you the next item.";
  return `Not done yet. Open in this run:\n${list}\n\nThe marks are set by autopilot, never during your turn: an item is proven and ticked when you stop. ${now} Work you already did for a later item counts when its turn comes and its evidence passes, so that turn can be short.`;
}
