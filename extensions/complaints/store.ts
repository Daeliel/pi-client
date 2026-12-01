import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG_DIR_NAME } from "../shared/config-paths";
import { writeFileAtomic } from "../shared/json-config";

/**
 * Problems the model reported with a check or gate: a failure that looks false, a demand it
 * cannot meet, unclear instructions, a flaky or stuck check. One JSON line each, in the
 * project's .pi/complaints.jsonl. A report never passes a check; it is for the user to read
 * (/complaints), and for improving the checks.
 */

export const KINDS = ["false failure", "impossible to satisfy", "unclear instructions", "flaky", "slow or stuck", "other"] as const;
export type ComplaintKind = (typeof KINDS)[number];

export interface Complaint {
  /** First reported (ISO). */
  t: string;
  /** Last reported (ISO); differs from t when the same problem came back. */
  last: string;
  check: string;
  kind: ComplaintKind;
  /** What the check said or asked for. */
  what: string;
  /** Why the model thinks it is wrong. */
  why: string;
  evidence: string;
  /** provider/model that reported it. */
  model: string;
  /** Times the same problem was reported. */
  count: number;
  status: "open" | "done";
}

const MAX_ENTRIES = 500;
const MAX_TEXT = 1200;

export function complaintsPath(cwd: string): string {
  return path.join(cwd, CONFIG_DIR_NAME, "complaints.jsonl");
}

export function readComplaints(cwd: string): Complaint[] {
  try {
    const out: Complaint[] = [];
    for (const line of fs.readFileSync(complaintsPath(cwd), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as Complaint);
      } catch {
        // skip a broken line
      }
    }
    return out;
  } catch {
    return [];
  }
}

function write(cwd: string, all: Complaint[]): void {
  const file = complaintsPath(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const kept = all.length > MAX_ENTRIES ? [...all.filter((c) => c.status === "open"), ...all.filter((c) => c.status === "done")].slice(0, MAX_ENTRIES) : all;
  writeFileAtomic(file, kept.map((c) => JSON.stringify(c)).join("\n") + (kept.length ? "\n" : ""));
}

const cut = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s);
const sameProblem = (a: string, b: string) => a.toLowerCase().replace(/\s+/g, " ").trim() === b.toLowerCase().replace(/\s+/g, " ").trim();

/** Record a report; the same open problem again only raises its count. Returns it and whether it was new. */
export function addComplaint(
  cwd: string,
  c: { check: string; kind: ComplaintKind; what: string; why: string; evidence?: string; model: string },
): { complaint: Complaint; isNew: boolean } {
  const all = readComplaints(cwd);
  const now = new Date().toISOString();
  const existing = all.find((x) => x.status === "open" && sameProblem(x.check, c.check) && sameProblem(x.what, c.what));
  if (existing) {
    existing.count += 1;
    existing.last = now;
    write(cwd, all);
    return { complaint: existing, isNew: false };
  }
  const complaint: Complaint = {
    t: now,
    last: now,
    check: cut(c.check.trim()),
    kind: c.kind,
    what: cut(c.what.trim()),
    why: cut(c.why.trim()),
    evidence: cut((c.evidence ?? "").trim()),
    model: c.model,
    count: 1,
    status: "open",
  };
  write(cwd, [...all, complaint]);
  return { complaint, isNew: true };
}

/** Mark open complaints done: by their number in the open list (1-based), or all. Returns how many. */
export function markDone(cwd: string, which: number[] | "all"): number {
  const all = readComplaints(cwd);
  const open = all.filter((c) => c.status === "open");
  let n = 0;
  open.forEach((c, i) => {
    if (which === "all" || which.includes(i + 1)) {
      c.status = "done";
      n++;
    }
  });
  if (n) write(cwd, all);
  return n;
}

export function formatComplaint(c: Complaint, n?: number): string {
  const d = new Date(c.last);
  const when = Number.isNaN(d.getTime()) ? c.last : `${d.toLocaleDateString()} ${d.toTimeString().slice(0, 5)}`;
  const lines = [
    `${n !== undefined ? `${n}. ` : ""}[${c.check}] ${c.kind}${c.count > 1 ? ` (×${c.count})` : ""} · ${when} · ${c.model}${c.status === "done" ? " · done" : ""}`,
    `   it said: ${c.what}`,
    `   why wrong: ${c.why}`,
  ];
  if (c.evidence) lines.push(`   evidence: ${c.evidence}`);
  return lines.join("\n");
}
