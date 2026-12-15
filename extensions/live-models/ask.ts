/**
 * Ask the models your own servers have loaded right now — the same question to each, the
 * answers side by side. For a second opinion, or to compare models before switching.
 * The user: /ask-models <question> (no question: what is loaded). The model: ask_models.
 */

export const ASK_TOOL = "ask_models";

export const ASK_SYSTEM =
  "Answer the question directly. Another model, or a person comparing models, asks it; your answer is shown beside other models' answers. " +
  "Say so when you are not sure.";

export interface LoadedModel {
  /** provider/id, as /model shows it. */
  spec: string;
  /** Listed by its server only to read images for another model. */
  eyes: boolean;
}

export interface Answer {
  spec: string;
  ok: boolean;
  text: string;
  error?: string;
  seconds: number;
}

/** A request that is about other models answering: then ask_models is offered. */
export function mentionsAskingModels(text: string): boolean {
  return (
    /\b(ask|asking|compare|comparing|poll|consult)\b[^.?!\n]{0,60}\bmodels\b/i.test(text) ||
    /\bmodels\b[^.?!\n]{0,60}\b(answer|say|think|reply)\b/i.test(text) ||
    /\bsecond opinion\b|\bother models?\b|\bwhich models are (loaded|available|running)\b|\bloaded models\b/i.test(text)
  );
}

/** "provider/id" → its parts; null when it is not one. */
export function splitSpec(spec: string): { provider: string; id: string } | null {
  const s = spec.trim();
  const slash = s.indexOf("/");
  return slash > 0 && slash < s.length - 1 ? { provider: s.slice(0, slash), id: s.slice(slash + 1) } : null;
}

export function loadedText(loaded: LoadedModel[], unreachable: string[] = []): string {
  const lines = loaded.length
    ? loaded.map((m) => `  ${m.spec}${m.eyes ? " (reads images for another model)" : ""}`)
    : ["  (none — no model is loaded on your servers right now)"];
  return [`Loaded now on your servers:`, ...lines, ...unreachable.map((u) => `  unreachable: ${u}`)].join("\n");
}

export function answersText(question: string, answers: Answer[]): string {
  const blocks = answers.map((a) =>
    a.ok ? `=== ${a.spec} (${a.seconds} s)\n${a.text.trim()}` : `=== ${a.spec}: no answer (${a.error ?? "unknown error"}, after ${a.seconds} s)`,
  );
  const n = answers.filter((a) => a.ok).length;
  return [`Asked ${answers.length} model(s): "${question.length > 200 ? `${question.slice(0, 200)}…` : question}" — ${n} answered.`, ...blocks].join("\n\n");
}
