import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Ctrl+Backspace deletes a whole word, as in most editors. Pi binds only Ctrl+W and
 * Alt+Backspace to that by default. The install script used to be the only place that added
 * it, so a Pi installed earlier and kept current with `pi update` never got it: pi-client now
 * adds it itself at startup. Other bindings in the file are kept, and a choice the user made
 * for this action is never changed.
 */

export const WORD_DELETE_ACTION = "tui.editor.deleteWordBackward";
export const WORD_DELETE_KEYS = ["ctrl+w", "alt+backspace", "ctrl+backspace"];

export type WordDeleteResult = "added" | "present" | "user-choice" | "unreadable";

export function ensureWordDelete(file: string): WordDeleteResult {
  let bindings: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    try {
      const raw = fs.readFileSync(file, "utf8").replace(/^﻿/, "");
      const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "unreadable";
      bindings = parsed as Record<string, unknown>;
    } catch {
      return "unreadable";
    }
  }
  const current = bindings[WORD_DELETE_ACTION];
  if (current !== undefined) {
    const keys = Array.isArray(current) ? current : [current];
    return keys.includes("ctrl+backspace") ? "present" : "user-choice";
  }
  bindings[WORD_DELETE_ACTION] = WORD_DELETE_KEYS;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(bindings, null, 2)}\n`, "utf8");
  return "added";
}
