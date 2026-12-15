/**
 * Catch a mistyped slash command ("/autpilot start") before it reaches the model as a
 * plain message. Only a close match to a known command counts, so a message that merely
 * starts with "/" (a path, a fraction) goes through untouched.
 */

/** Pi's built-in commands: the editor runs these itself, but their typos still reach extensions. */
export const BUILTIN_COMMANDS = [
  "settings", "model", "tree", "thinking", "scoped-models", "export", "import", "share", "bug", "copy",
  "name", "session", "changelog", "hotkeys", "fork", "clone", "trust", "login", "logout", "new",
  "compact", "resume", "reload", "quit",
];

/** Edit distance counting a swap of two neighbouring letters as one edit. */
export function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2]![j - 2]! + 1);
      d[i]![j] = v;
    }
  }
  return d[a.length]![b.length]!;
}

export interface SlashFix {
  typed: string;
  command: string;
  /** The input with the command name corrected, arguments kept. */
  text: string;
}

/** The corrected input when `text` starts with a near-miss of exactly one known command; else null. */
export function fixSlashTypo(text: string, commands: readonly string[]): SlashFix | null {
  const m = /^\/([A-Za-z][\w:-]*)(?=\s|$)/.exec(text);
  if (!m) return null;
  const typed = m[1]!;
  const lower = typed.toLowerCase();
  const known = new Set(commands);
  if (known.has(typed)) return null;
  if (known.has(lower)) return { typed, command: lower, text: `/${lower}${text.slice(m[0].length)}` };
  if (lower.length < 3) return null;
  const allowed = lower.length <= 4 ? 1 : 2;
  let best: string[] = [];
  let bestDistance = Infinity;
  for (const name of known) {
    const dist = editDistance(lower, name.toLowerCase());
    if (dist > allowed || dist > bestDistance) continue;
    if (dist < bestDistance) {
      bestDistance = dist;
      best = [name];
    } else best.push(name);
  }
  if (best.length !== 1) return null;
  const command = best[0]!;
  return { typed, command, text: `/${command}${text.slice(m[0].length)}` };
}
