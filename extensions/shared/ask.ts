import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { emitApp, newAskId, type AskOption } from "./app-events";

/**
 * Dialogs that also carry plain words for an app. Each sends an `ask` event, then opens the
 * usual dialog: the terminal sees exactly what it saw before, an app shows its own card.
 */

export interface Plain {
  /** The question in plain words, first person, no paths or commands. */
  say: string;
  why?: string;
  /** The technical side; defaults to the dialog's own text. */
  detail?: string;
}

type Ctx = Pick<ExtensionContext, "ui" | "mode">;

/** One choice: the exact string the dialog shows (and returns), and its plain button label. */
export interface Choice {
  value: string;
  label: string;
  id?: string;
}

function idOf(c: Choice, i: number): string {
  return c.id ?? (c.label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `option-${i + 1}`);
}

export async function askSelect(
  pi: ExtensionAPI,
  ctx: Ctx,
  title: string,
  choices: Choice[],
  plain: Plain,
): Promise<string | undefined> {
  const options: AskOption[] = choices.map((c, i) => ({ id: idOf(c, i), label: c.label, value: c.value }));
  emitApp(pi, ctx, { kind: "ask", askId: newAskId(), type: "question", ...plain, detail: plain.detail ?? title, options, dialogTitle: title });
  return ctx.ui.select(title, choices.map((c) => c.value));
}

/** A yes/no question. The app answers `confirmed: true` for the option with id "yes". */
export async function askConfirm(
  pi: ExtensionAPI,
  ctx: Ctx,
  title: string,
  message: string,
  plain: Plain & { yes?: string; no?: string },
): Promise<boolean> {
  const { yes = "Yes", no = "No", ...words } = plain;
  emitApp(pi, ctx, {
    kind: "ask",
    askId: newAskId(),
    type: "question",
    ...words,
    detail: words.detail ?? `${title}\n${message}`,
    options: [
      { id: "yes", label: yes, value: "yes" },
      { id: "no", label: no, value: "no" },
    ],
    dialogTitle: title,
  });
  return ctx.ui.confirm(title, message);
}

/** Free text. */
export async function askInput(
  pi: ExtensionAPI,
  ctx: Ctx,
  title: string,
  placeholder: string,
  plain: Plain,
): Promise<string | undefined> {
  emitApp(pi, ctx, { kind: "ask", askId: newAskId(), type: "tell", ...plain, placeholder, options: [], dialogTitle: title });
  return ctx.ui.input(title, placeholder);
}
