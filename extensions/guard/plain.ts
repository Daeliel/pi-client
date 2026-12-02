import type { Finding, Kind } from "./rules";

/**
 * The guard's findings in words for someone who does not code (the app channel's `say`):
 * no paths, no commands. The terminal keeps the exact text.
 */

export function plainWhat(f: Finding): string {
  switch (f.kind) {
    case "strict":
      return "run a command that can change things";
    case "outside":
      return "change a file outside your project";
    case "web":
      return "reach the internet after reading web pages";
    case "secret":
      return f.what.startsWith("change") ? "change a file that can hold passwords or keys" : "look at something that can hold passwords or keys";
    case "command":
      if (/outside the project\)$/.test(f.what)) return "delete files outside your project";
      if (f.what.startsWith("delete a folder named by a variable")) return "delete a folder (I can't tell which one in advance)";
      return f.what.replace(/\s*\([^)]*\)\s*$/, "");
  }
}

const WHY: Record<Kind, string> = {
  command: "This can't easily be undone.",
  secret: "Passwords and keys should stay private.",
  outside: "It's outside the folder you gave me.",
  web: "Web pages can carry instructions meant to trick me.",
  strict: "You asked me to check with you before every change.",
};

const RISK: Record<Kind, "low" | "medium" | "high"> = { strict: "low", outside: "medium", web: "medium", secret: "high", command: "high" };
const ORDER = ["low", "medium", "high"] as const;

/** One sentence, the reasons and the risk for a set of findings. */
export function plainAsk(findings: Finding[]): { say: string; why: string; risk: "low" | "medium" | "high" } {
  const whats = [...new Set(findings.map(plainWhat))];
  const say = `I'd like to ${whats.join(", and ")}.`;
  const why = [...new Set(findings.map((f) => WHY[f.kind]))].join(" ");
  const risk = findings.reduce<"low" | "medium" | "high">((r, f) => (ORDER.indexOf(RISK[f.kind]) > ORDER.indexOf(r) ? RISK[f.kind] : r), "low");
  return { say, why, risk };
}

/** What happened, after the decision. */
export function plainOutcome(findings: Finding[], allowed: boolean, by: "you" | "rule"): string {
  const whats = [...new Set(findings.map(plainWhat))].join(", and ");
  if (allowed) return `You let me ${whats}.`;
  return by === "you" ? `You stopped me: I won't ${whats}.` : `Stopped: I can't ${whats} while nobody is here to approve it.`;
}
