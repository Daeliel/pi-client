import * as fs from "node:fs";
import * as path from "node:path";
import type { BlueprintItem } from "../plan/blueprint";
import type { Moment } from "../plan/walkthrough";
import type { PolishLevel } from "../polish/config";
import { isSameWeakness } from "../polish/inventory";

/**
 * Effort (DESIGN.md section 7a): one choice at the start of a run that makes it try harder on
 * two sides, named by what the person sees — How it looks (polish, called per moment) and How
 * it works (deeper criteria per item, and a "real user" check per moment). Plain functions, so
 * every rule is testable without a model.
 */

export type Effort = "draft" | "basic" | "standard" | "best" | "ultra";
export const EFFORTS: Effort[] = ["draft", "basic", "standard", "best", "ultra"];
/** Draft is the whole run or nothing: a side on its own goes from Basic up (its passes are checks too). */
export const SIDE_EFFORTS: Effort[] = ["basic", "standard", "best", "ultra"];

export interface RunEffort {
  looks: Effort;
  works: Effort;
}

export function isEffort(v: unknown): v is Effort {
  return typeof v === "string" && (EFFORTS as string[]).includes(v);
}

export function rank(e: Effort): number {
  return EFFORTS.indexOf(e);
}

export function effortName(e: Effort): string {
  return e === "draft" ? "Draft" : e === "basic" ? "Basic" : e === "standard" ? "Standard" : e === "best" ? "Best" : "Ultra";
}

/** One line for the dialog, footer and report: "Best" or "Looks: Ultra · Works: Standard". */
export function describeEffort(e: RunEffort): string {
  return e.looks === e.works ? effortName(e.looks) : `Looks: ${effortName(e.looks)} · Works: ${effortName(e.works)}`;
}

/** Draft (DESIGN 7b): build the whole thing fast with no checks; the user tries it at the end. */
export function isDraft(e: RunEffort): boolean {
  return e.looks === "draft" || e.works === "draft";
}

/** How it looks: the polish level a run uses for its looks passes. */
export function looksLevel(e: Effort): PolishLevel {
  return e === "draft" || e === "basic" ? "basic" : e === "standard" ? "standard" : e === "best" ? "showcase" : "ultimate";
}

export const DEFAULT_WORKS_CHECKS: Record<Effort, number> = { draft: 0, basic: 0, standard: 1, best: 2, ultra: 3 };

// ---------- the dialog ----------

export const EFFORT_OPTIONS: Record<Effort, string> = {
  draft: "Draft — builds the whole thing fast, no checks; you try it at the end",
  basic: "Basic — builds what's planned, nothing extra",
  standard: "Standard — one check that it works as a real user expects, one design pass per screen",
  best: "Best — deeper checks (wrong input, errors, empty screens, feedback) and more design passes · about 2–3× longer",
  ultra: "Ultra — everything, plus recovery, keyboard and lots of data; a second model reviews when one is available · about 4× longer",
};
export const SET_EACH = "Set each side separately…";

export function effortFromOption(option: string | undefined): Effort | null {
  if (!option) return null;
  return EFFORTS.find((e) => option === EFFORT_OPTIONS[e] || option.toLowerCase().startsWith(e)) ?? null;
}

// ---------- deeper criteria (step 1) ----------

const BEST_CASES = ["wrong or unusual input", "errors shown to the person", "what an empty or first-use screen does", "feedback after every action (saved, sent, failed)"];
const ULTRA_CASES = [...BEST_CASES, "recovery (undo, retry, nothing lost on a reload or dropped connection)", "keyboard use", "behaviour with a lot of data"];

/** The cases an item a person uses must cover at this effort; none below Best. */
export function casesFor(e: Effort): string[] {
  return e === "ultra" ? ULTRA_CASES : e === "best" ? BEST_CASES : [];
}

/**
 * Items a person does something with (they have `input:`) — the ones deeper criteria apply
 * to: wrong input, feedback after an action. Items that only show something are covered by
 * the moment's how-it-works check instead.
 */
export function personFacing(item: BlueprintItem): boolean {
  return Boolean(item.fields.input);
}

/** Items that need a `cases:` field at this effort and have none. */
export function missingCases(items: BlueprintItem[], e: Effort): BlueprintItem[] {
  if (casesFor(e).length === 0) return [];
  return items.filter((i) => personFacing(i) && i.mark !== "-" && !(i.fields.cases ?? "").trim());
}

/** blueprint_check problems: what to add, in the item's own line. */
export function casesProblems(items: BlueprintItem[], e: Effort): string[] {
  const missing = missingCases(items, e);
  if (missing.length === 0) return [];
  return [
    `Effort ${effortName(e)}: ${missing.map((i) => i.id).join(", ")} ${missing.length === 1 ? "has" : "have"} no \`cases:\` field. ` +
      `Add \`· cases: <which of these the item handles>\` — ${casesFor(e).join("; ")} — or \`· cases: n/a — <why>\` when none apply. Its spec tests each case listed.`,
  ];
}

/** The part of an item's brief about deeper criteria; "" when none apply. */
export function casesBrief(item: BlueprintItem, e: Effort): string {
  const cases = casesFor(e);
  if (cases.length === 0 || !personFacing(item)) return "";
  const have = (item.fields.cases ?? "").trim();
  return have
    ? `\nHow it works (effort ${effortName(e)}): its spec must also test these cases — ${have}.`
    : `\nHow it works (effort ${effortName(e)}): before building, add \`· cases: …\` to ${item.id}'s line in the blueprint — which of these it handles: ${cases.join("; ")} (or \`cases: n/a — why\`). Then build them, and make its spec test each one. Without a cases field ${item.id} is not proven.`;
}

/** The proof gate for deeper criteria: a person-facing item at Best+ needs its `cases:` field. */
export function casesGate(item: BlueprintItem, e: Effort): string | null {
  if (casesFor(e).length === 0 || !personFacing(item) || (item.fields.cases ?? "").trim()) return null;
  return `${item.id} has no \`cases:\` field yet (effort ${effortName(e)}). Add \`· cases: …\` to its line in the blueprint — ${casesFor(e).join("; ")} — or \`cases: n/a — why\`, and make its spec test each case.`;
}

// ---------- the works check (step 2) ----------

export interface WorksGap {
  /** What the person tried. */
  tried: string;
  /** What happened. */
  happened: string;
  /** What should happen. */
  should: string;
  /** Seen in the running app (play, a scenario) or shown by a spec — not read from the code. */
  seen: boolean;
  /** A new feature rather than a gap in this moment: it becomes a later item, not a fix. */
  newFeature?: boolean;
}

export interface LedgerGap {
  text: string;
  namings: number;
  state: "fixing" | "needs-you" | "later" | "guess" | "fixed";
}

export interface WorksLedger {
  rounds: number;
  gaps: LedgerGap[];
  /** The last round named nothing to fix: no further rounds. */
  settled?: boolean;
}

export function gapText(g: WorksGap): string {
  return `${g.tried.trim()} — ${g.happened.trim()} — should: ${g.should.trim()}`;
}

export interface RoundResult {
  fix: LedgerGap[];
  later: LedgerGap[];
  guesses: LedgerGap[];
  exhausted: LedgerGap[];
  resolved: LedgerGap[];
}

/**
 * Merge one round's gaps into the moment's ledger. A gap named again means the fix did not
 * land; named `maxNamings` times it is left for the person. Gaps being fixed that were not
 * named again count as fixed.
 */
export function recordRound(ledger: WorksLedger, gaps: WorksGap[], maxNamings: number): RoundResult {
  const out: RoundResult = { fix: [], later: [], guesses: [], exhausted: [], resolved: [] };
  const matched = new Set<LedgerGap>();
  for (const g of gaps) {
    const text = gapText(g);
    const old = ledger.gaps.find((o) => !matched.has(o) && (o.state === "fixing" || o.state === "needs-you") && isSameWeakness(o.text, text));
    if (old) {
      matched.add(old);
      old.namings += 1;
      old.text = text;
      if (old.namings >= maxNamings || old.state === "needs-you") {
        old.state = "needs-you";
        out.exhausted.push(old);
      } else out.fix.push(old);
      continue;
    }
    const fresh: LedgerGap = { text, namings: 1, state: g.newFeature ? "later" : g.seen ? "fixing" : "guess" };
    ledger.gaps.push(fresh);
    matched.add(fresh);
    (fresh.state === "later" ? out.later : fresh.state === "guess" ? out.guesses : out.fix).push(fresh);
  }
  for (const o of ledger.gaps) {
    if (o.state === "fixing" && !matched.has(o)) {
      o.state = "fixed";
      out.resolved.push(o);
    }
  }
  ledger.rounds += 1;
  ledger.settled = out.fix.length === 0;
  return out;
}

export function emptyLedger(): WorksLedger {
  return { rounds: 0, gaps: [] };
}

/** What to do with a round's gaps — the works_report reply. */
export function roundInstructions(momentId: string, r: RoundResult, secondOpinion: string[] = []): string {
  const parts: string[] = [];
  if (r.resolved.length) parts.push(`Fixed since the last round: ${r.resolved.length}.`);
  if (r.fix.length) {
    parts.push(
      `Fix these now, within ${momentId}'s items only. Before each edit write one line: \`Fixing: <gap>\`. A fix that changes behaviour adds or updates a test in the item's spec, so it stays proven:\n${r.fix.map((g) => `  - ${g.text}${g.namings > 1 ? ` (named ${g.namings}x — the last fix did not land: do something different)` : ""}`).join("\n")}`,
    );
  }
  if (r.later.length) {
    parts.push(`New features, not fixes — add each as an item in the blueprint's \`## later\` tier (\`- [ ] **R-nn** … · serves: … · proves: …\`) with the reason, and do not build them now:\n${r.later.map((g) => `  - ${g.text}`).join("\n")}`);
  }
  if (r.guesses.length) parts.push(`Not seen in the running app, so not fixed now (reported only):\n${r.guesses.map((g) => `  - ${g.text}`).join("\n")}`);
  if (r.exhausted.length) parts.push(`Named too often without a fix landing — left for the person (listed in the report):\n${r.exhausted.map((g) => `  - ${g.text}`).join("\n")}`);
  if (secondOpinion.length) {
    parts.push(`A second reviewer suggests checking these too. Try each in the running app; fix only what you can reproduce, the same way:\n${secondOpinion.map((s) => `  - ${s}`).join("\n")}`);
  }
  if (!r.fix.length && !secondOpinion.length) parts.push(`Nothing to fix in ${momentId}.`);
  parts.push("Then stop: end your turn. Autopilot re-proves the moment's items and continues.");
  return parts.join("\n\n");
}

const WORKS_ASK = (m: Moment) =>
  `You are a real user of this app, going through ${m.id} ${m.title} for its purpose. Use it the way that person would — in the running app (play, or a scenario), not by reading the code. ` +
  "Then call works_report with **up to three** things most missing or most annoying (zero is fine — say why in none_reason), each as: what you tried — what happened — what should happen. " +
  "Mark `seen: true` only for what you saw happen in the running app or in a spec run; anything you only expect from reading the code is `seen: false` (reported, not fixed). " +
  "A gap that is really a new feature, not part of this moment's purpose, is `new_feature: true`. How it looks is not part of this check — only what happens.";

/** Added to the moment check at Standard and above: the check's second half. */
export function worksSection(m: Moment, round: number, cap: number): string {
  return `\n\nHOW IT WORKS (check ${round}/${cap}) — after moment_check: ${WORKS_ASK(m)}`;
}

/** A later works round (2 and up). */
export function buildWorksPrompt(m: Moment, items: BlueprintItem[], round: number, cap: number, open: LedgerGap[]): string {
  const still = open.length ? `\n\nStill open from the last round (check whether each now works):\n${open.map((g) => `  - ${g.text}`).join("\n")}` : "";
  return `AUTOPILOT — HOW IT WORKS ${m.id} ${m.title} (check ${round}/${cap}) · items: ${items.map((i) => i.id).join(", ")}

${WORKS_ASK(m)}${still}`;
}

/** The person-facing system note a second model gets at Ultra. */
export const SECOND_OPINION_SYSTEM =
  "You review an app for a person who will use it. You are given one moment of the app (what the person should see and do), what the builder already found, and maybe a screenshot. " +
  "Name up to three more things a real user would find missing or annoying in what happens — not how it looks. One per line, as: what they try — what goes wrong — what should happen. " +
  'If you see nothing more, answer "NONE".';

export function parseSecondOpinion(text: string): string[] {
  if (/^\s*none\b/i.test(text)) return [];
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim())
    .filter((l) => l.length > 8 && !/^none\b/i.test(l))
    .slice(0, 3);
}

// ---------- the report ----------

export function worksSummary(ledgers: Record<string, WorksLedger> | undefined): string[] {
  const all = Object.values(ledgers ?? {}).flatMap((l) => l.gaps);
  if (all.length === 0) return [];
  const n = (s: LedgerGap["state"]) => all.filter((g) => g.state === s);
  const lines = [`How it works: ${all.length} gap(s) found · ${n("fixed").length + n("fixing").length} fixed · ${n("later").length} moved to later · ${n("guess").length} not seen (reported only)`];
  const you = n("needs-you");
  if (you.length) lines.push(`  Needs you: ${you.map((g) => g.text.slice(0, 120)).join("; ")}`);
  return lines;
}

/**
 * The how-it-works effort in play for blueprint_check: the run's (running or paused) when there
 * is one, else the default from autopilot's config file (read here without importing it, to
 * keep plan → autopilot one-way). Below Best, deeper criteria are not asked for.
 */
export function effortInPlay(cwd: string, blueprintPath: string, configured: Effort): Effort {
  try {
    const run = JSON.parse(fs.readFileSync(path.resolve(cwd, path.dirname(blueprintPath), "run.json"), "utf8")) as { status?: string; effort?: RunEffort };
    if ((run.status === "running" || run.status === "paused") && run.effort && isEffort(run.effort.works)) return run.effort.works;
  } catch {
    /* no run */
  }
  return configured;
}
