import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readBlueprint, servesOf, type BlueprintItem } from "./blueprint";
import type { PlanConfig } from "./config";
import { readPoints, type Point } from "./sources";
import { momentOf, parseExperience, type Experience, type Moment } from "./walkthrough";
import { runCriticCompletion } from "../polish/critic";
import { loadVisionRelayConfig, pickRelayModel, relayWanted, sessionSeesImages } from "../shared/vision-relay";
import { loadVisionImages } from "../scenarios/vision";
import { loadConfig as loadScenariosConfig } from "../scenarios/config";
import { loadVideoConfig, makeTempDir, removeTempDir } from "../shared/video";
import { watch } from "../video/index";

/**
 * Moment checks — when every item of a moment is built, check the moment as a whole:
 *  1. narrate: the model says what the code now does at this moment, next to the
 *     moment's fields and the source's words — mismatches of meaning surface here;
 *  2. screen: a separate request that sees ONLY a screenshot answers questions made from
 *     the moment's fields (without their answers) — missing information surfaces here.
 * Records live in checks.json beside the blueprint; a moment is checked again when the
 * set of its items changes (an item added or reopened).
 */

interface CheckRecord {
  /** Item ids complete when the check ran. */
  items: string[];
  at: string;
  /** asked = the check was requested; done = moment_check reported. */
  state: "asked" | "done";
  differences?: number;
  screen?: "answered" | "no screenshot" | "no vision model";
}

type Checks = Record<string, CheckRecord>;

function checksPath(cwd: string, config: PlanConfig): string {
  return path.resolve(cwd, path.dirname(config.blueprintPath), "checks.json");
}

export function readChecks(cwd: string, config: PlanConfig): Checks {
  try {
    return JSON.parse(fs.readFileSync(checksPath(cwd, config), "utf8")) as Checks;
  } catch {
    return {};
  }
}

function writeChecks(cwd: string, config: PlanConfig, checks: Checks): void {
  const file = checksPath(cwd, config);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(checks, null, 2)}\n`, "utf8");
}

function itemsOf(items: BlueprintItem[], momentId: string): BlueprintItem[] {
  return items.filter((i) => momentOf(i) === momentId);
}

function sameItems(a: string[], b: string[]): boolean {
  return a.length === b.length && [...a].sort().join() === [...b].sort().join();
}

/** Moments whose items are all done and that were not checked with exactly these items. */
export function pendingMoments(cwd: string, config: PlanConfig): Moment[] {
  const bp = readBlueprint(cwd, config.blueprintPath);
  if (!bp) return [];
  const checks = readChecks(cwd, config);
  return parseExperience(bp.text).moments.filter((m) => {
    const mine = itemsOf(bp.parsed.items, m.id);
    if (mine.length === 0 || mine.some((i) => i.mark !== "x")) return false;
    const rec = checks[m.id];
    return !rec || !sameItems(rec.items, mine.map((i) => i.id));
  });
}

/** Note that a check was asked for, so an unanswered request is not repeated forever. */
export function markAsked(cwd: string, config: PlanConfig, momentId: string): void {
  const bp = readBlueprint(cwd, config.blueprintPath);
  if (!bp) return;
  const checks = readChecks(cwd, config);
  checks[momentId] = { items: itemsOf(bp.parsed.items, momentId).map((i) => i.id), at: new Date().toISOString(), state: "asked" };
  writeChecks(cwd, config, checks);
}

/**
 * Questions from the moment's fields — what to look for, never the answer.
 *
 * The look is a stranger seeing the app for the first time, often a small model. It answers
 * well when it describes what is there, badly when it must match the plan's own names
 * ("species silhouette") to pixels. So: a description first, then each thing to look for in
 * plain visual words (`lookFor`, from the model that built it; else the plan's words).
 * A still shows no movement: what the person does, the feedback and what comes next are
 * asked only of a recording.
 */
export function screenQuestions(m: Moment, opts: { lookFor?: string[]; recording?: boolean } = {}): string[] {
  const rec = Boolean(opts.recording);
  const where = rec ? "in the recording" : "on screen";
  const qs: string[] = [
    rec
      ? "Describe what happens in the recording, in order: what is on screen, what the person does, and what changes — with times."
      : "Describe the screen: what kind of screen it is, every piece of text exactly as written, and the main things shown and where (top, left, centre…).",
  ];
  if (m.fields.Decision) qs.push(`What choices does it offer the person ${where} (buttons, options, paths, things to pick)?`);
  const planned = (m.fields["Needs to see"] ?? "")
    .split(/[;,]|\band\b/)
    .map((s) => s.trim())
    .filter((s) => s.length > 2);
  const looks = (opts.lookFor ?? []).map((s) => s.trim()).filter((s) => s.length > 2);
  const bare = (s: string) => s.replace(/[\s.;:]+$/, "");
  for (const n of (looks.length ? looks : planned).slice(0, 6)) {
    qs.push(`Look for: ${bare(n)}. Is it ${where}? If yes, what it looks like and where. If nothing could be it, say "not shown".`);
  }
  if (rec) {
    if (m.fields.Does) qs.push("What does the person do — which control or input?");
    if (m.fields.Feedback) qs.push("Right after they act, what shows that it worked, and how soon?");
    if (m.fields.Then) qs.push("What happens next, and when?");
  } else if (m.fields.Does) {
    qs.push("Which controls, keys or buttons does the screen show or hint at (labels, icons, prompts)?");
  }
  return qs;
}

const LOOK_SYSTEM =
  "You see an app or game for the first time. Answer only from what you see. Describe what is there even when you do not know what it means — " +
  'colours, shapes, text, positions. Say "not shown" only when nothing could be the thing asked about; when something might be it, say "unclear" and describe it. Do not guess what the app probably does.';

/** The request sent to the model when a moment's items are all built. */
/** `blind`: nothing here can see images — no screenshot step; the narration against the code is the check. */
export function buildMomentCheckPrompt(m: Moment, items: BlueprintItem[], exp: Experience, points: Point[], blind = false, canWatch = false): string {
  const fields = Object.entries(m.fields)
    .map(([k, v]) => `  ${k}: ${v}`)
    .join("\n");
  const served = new Set(items.flatMap(servesOf));
  const quotes = points.filter((p) => served.has(p.id));
  const readings = exp.interpretations.filter((i) => i.points.some((s) => served.has(s)));
  const last = blind
    ? "3. Call moment_check with the moment, your narration and the differences. No screenshot: nothing here can see images."
    : `3. Take a screenshot of this moment as the person sees it (play to reach it, or a spec that saves one) — a separate look that sees only that image will answer questions about it.${
        canWatch
          ? " If you can also record a short video of the person doing it (a few seconds, e.g. Playwright's recordVideo), pass it as recording: then what they do, the feedback and what comes next are checked too. A still cannot show those."
          : ""
      }
4. Call moment_check with the moment, your narration, the differences, the screenshot path, and look_for: each thing the person needs to see, in plain visual words a stranger could check (colour, shape, text, place) — not the plan's names for them.`;
  return `MOMENT CHECK ${m.id} ${m.title} — all its items are built (${items.map((i) => i.id).join(", ")}). Check the moment as a whole, as the person experiences it:

${m.id} as planned:
${fields}
${quotes.length ? `\nThe source's own words:\n${quotes.map((p) => `  ${p.id}: "${p.quote}"`).join("\n")}` : ""}${readings.length ? `\nHow you read them:\n${readings.map((i) => `  ${i.id}: ${i.text}`).join("\n")}` : ""}

1. Narrate this moment from the code as it is now — what is on screen, and what happens when the person does each thing (name the file and function). Not from memory of what you meant to build.
2. List every difference between that narration and the plan above (fields and source words). "Clicking selects one node" vs "clicking moves the train now" is a difference.
   Movement too — a screenshot cannot show it. With play, leave this moment's screen alone with watch: {}, and watch again right after the person's action: the measured report names shaking, flashes, flicker and speeds. Shaking or flicker the plan does not ask for is a difference.
${last}`;
}

/**
 * The fresh look: a separate request with only the screenshot and the questions. The
 * session model when it sees images, else the vision-relay model; null when nothing can.
 */
export async function screenCheck(
  ctx: ExtensionContext,
  look: { screenshot?: string; recording?: string; lookFor?: string[] },
  m: Moment,
): Promise<{ answers: string } | { skipped: string }> {
  if (look.recording) {
    const abs = path.resolve(ctx.cwd, look.recording);
    if (!fs.existsSync(abs)) return { skipped: `no such recording: ${look.recording}` };
    const questions = screenQuestions(m, { lookFor: look.lookFor, recording: true });
    const temp = makeTempDir();
    try {
      const text = await watch(
        ctx,
        loadVideoConfig(ctx.cwd),
        { path: abs, prompt: `${LOOK_SYSTEM}\n\nAnswer each question, numbered:\n${questions.map((q, i) => `${i + 1}. ${q}`).join("\n")}` },
        temp,
        () => {},
        ctx.signal,
      );
      return { answers: questions.map((q, i) => `Q${i + 1} ${q}`).join("\n") + `\n\nAnswers (seeing only the recording):\n${text.trim()}` };
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (!look.screenshot) return { skipped: `the recording could not be watched: ${why}` };
      // A screenshot was given too: fall back to the still.
    } finally {
      removeTempDir(temp);
    }
  }
  if (!look.screenshot) return { skipped: "no screenshot or recording given" };
  const abs = path.resolve(ctx.cwd, look.screenshot);
  if (!fs.existsSync(abs)) return { skipped: `no such screenshot: ${look.screenshot}` };
  const { images } = await loadVisionImages([abs], loadScenariosConfig(ctx.cwd));
  if (images.length === 0) return { skipped: "the screenshot could not be loaded" };
  const config = loadVisionRelayConfig(ctx.cwd);
  const relay = relayWanted(ctx, config) ? (await pickRelayModel(ctx, config.relayModel)).model : null;
  const model = relay ?? (sessionSeesImages(ctx) ? ctx.model : null);
  if (!model) return { skipped: "no model here can see images (set one with /vision model)" };
  const questions = screenQuestions(m, { lookFor: look.lookFor });
  const reply = await runCriticCompletion(
    ctx,
    model,
    LOOK_SYSTEM,
    `Answer each question, numbered. Question 1 may take a few lines; the rest one line each.\n${questions.map((q, i) => `${i + 1}. ${q}`).join("\n")}`,
    images,
    ctx.signal,
  );
  if (!reply.ok) return { skipped: `the screen check failed: ${reply.error ?? "no answer"}` };
  return { answers: questions.map((q, i) => `Q${i + 1} ${q}`).join("\n") + `\n\nAnswers (seeing only the screenshot — a still, so nothing about movement or timing):\n${reply.text.trim()}` };
}

export function recordCheck(cwd: string, config: PlanConfig, momentId: string, differences: number, screen: CheckRecord["screen"]): void {
  const bp = readBlueprint(cwd, config.blueprintPath);
  if (!bp) return;
  const checks = readChecks(cwd, config);
  checks[momentId] = {
    items: itemsOf(bp.parsed.items, momentId).map((i) => i.id),
    at: new Date().toISOString(),
    state: "done",
    differences,
    screen,
  };
  writeChecks(cwd, config, checks);
}

/** For the check prompt: the moment, its items and the context they need. */
export function momentContext(cwd: string, config: PlanConfig, momentId: string): { moment: Moment; items: BlueprintItem[]; exp: Experience; points: Point[] } | null {
  const bp = readBlueprint(cwd, config.blueprintPath);
  if (!bp) return null;
  const exp = parseExperience(bp.text);
  const moment = exp.moments.find((m) => m.id === momentId);
  if (!moment) return null;
  return { moment, items: itemsOf(bp.parsed.items, momentId), exp, points: readPoints(cwd, config.blueprintPath)?.points ?? [] };
}
