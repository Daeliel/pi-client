import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { playtestOn } from "../shared/playtest";
import { addComplaint, complaintsPath, formatComplaint, KINDS, markDone, readComplaints, type ComplaintKind } from "./store";
import { wordCompletions } from "../shared/completions";

/**
 * complaints — the model can say that a check or gate looks wrong: verify fails work that is
 * right, a scenario demands something impossible, a procedure is unclear, a check is flaky or
 * stuck. Reports are recorded for the user (/complaints). A report never passes a check: the
 * model keeps doing what the check asks, or stops and tells the user why it cannot. That way
 * it cannot become a way out, and the reports show where the checks themselves need work.
 */

export const TOOL = "report_check_problem";
/** Reports per run: past this the model is working on the problem, not reporting it. */
export const MAX_PER_RUN = 3;

const GUIDE =
  "## When a check seems wrong\n\n" +
  `If a check, gate or verification step seems wrong (it fails work that is right, demands something impossible, is unclear, flaky or stuck), call ${TOOL} once with what it said and why. ` +
  "It is recorded for the user; it does not pass the check. Then keep doing what the check asks, or stop and tell the user why you cannot.";

export const RECORDED =
  "Recorded for the user (/complaints). This does not change the check: keep working on what it asks, " +
  "or if you truly cannot meet it, stop and tell the user why.";

/** The closest known kind for what a model wrote ("false-failure", "Flaky test" …). */
export function kindOf(raw: string): ComplaintKind {
  const r = raw.toLowerCase();
  if (/false|wrong(ly)?|incorrect|passes|is right/.test(r)) return "false failure";
  if (/impossib|cannot|can't|contradict/.test(r)) return "impossible to satisfy";
  if (/unclear|confus|ambig|vague/.test(r)) return "unclear instructions";
  if (/flak|random|intermittent|sometimes/.test(r)) return "flaky";
  if (/slow|stuck|hang|timeout|time out|loop/.test(r)) return "slow or stuck";
  return "other";
}

export default function (pi: ExtensionAPI) {
  let thisRun = 0;

  pi.on("before_agent_start", async (event) => {
    thisRun = 0;
    if (playtestOn()) return; // no checks in playtest mode
    return { systemPrompt: `${event.systemPrompt}\n\n${GUIDE}` };
  });

  pi.registerTool({
    name: TOOL,
    label: "Report Check Problem",
    description:
      "Tell the user that a check or gate seems wrong: it fails work that is right, demands something impossible, " +
      "is unclear, flaky or stuck. Recorded for the user; it does not pass the check.",
    promptSnippet: "Report a check or gate that seems wrong (recorded for the user; does not pass it)",
    parameters: Type.Object({
      check: Type.String({ description: "Which check or gate: verify, scenarios, browser console, visual QA, polish, autopilot, plan, guard, or another name." }),
      kind: Type.String({ description: `What is wrong with it: ${KINDS.join(", ")}.` }),
      what: Type.String({ description: "What the check said or asked for, as close to its words as you can." }),
      why: Type.String({ description: "Why you think it is wrong, in plain words." }),
      evidence: Type.Optional(Type.String({ description: "What shows it: an output line, a file and line, a command and its result." })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx: ExtensionContext) {
      if (thisRun >= MAX_PER_RUN) {
        return {
          content: [{ type: "text", text: `Not recorded: ${MAX_PER_RUN} reports this run already. ${RECORDED.replace(/^Recorded for the user \(\/complaints\)\. /, "")}` }],
          details: {},
        };
      }
      thisRun++;
      const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown model";
      const { complaint, isNew } = addComplaint(ctx.cwd, {
        check: params.check || "unknown",
        kind: (KINDS as readonly string[]).includes(params.kind) ? (params.kind as ComplaintKind) : kindOf(params.kind ?? ""),
        what: params.what,
        why: params.why,
        evidence: params.evidence,
        model,
      });
      if (ctx.hasUI) {
        ctx.ui.notify(
          `${isNew ? "The model reports" : `Reported again (×${complaint.count})`}: the ${complaint.check} check — ${complaint.kind}. /complaints to read it.`,
          "info",
        );
      }
      return { content: [{ type: "text", text: RECORDED }], details: { complaint } };
    },
  });

  pi.registerCommand("complaints", {
    description: "Problems the model reported with checks and gates. /complaints [all] · /complaints done <n…|all>",
    getArgumentCompletions: wordCompletions({
      all: { description: "include the ones marked done" },
      done: { description: "mark reports handled: a number from the list, or all", next: { all: "every open report" } },
    }),
    handler: async (args, ctx) => {
      const [first = "", ...rest] = args.trim().toLowerCase().split(/\s+/);
      if (first === "done") {
        const which = rest[0] === "all" ? "all" : rest.map(Number).filter((n) => Number.isInteger(n) && n > 0);
        if (which !== "all" && which.length === 0) {
          ctx.ui.notify("/complaints done <number…> or /complaints done all", "info");
          return;
        }
        const n = markDone(ctx.cwd, which);
        ctx.ui.notify(n ? `Marked ${n} as done.` : "Nothing matched: /complaints lists the open ones with their numbers.", "info");
        return;
      }
      const all = readComplaints(ctx.cwd);
      const open = all.filter((c) => c.status === "open");
      const shown = first === "all" ? all : open;
      if (shown.length === 0) {
        ctx.ui.notify(first === "all" || all.length === 0 ? "No reports from the model about the checks in this project." : `No open reports (${all.length} done). /complaints all shows them.`, "info");
        return;
      }
      const body = shown.map((c) => formatComplaint(c, c.status === "open" ? open.indexOf(c) + 1 : undefined)).join("\n\n");
      ctx.ui.notify(
        `${first === "all" ? "All reports" : "Open reports"} about the checks (${complaintsPath(ctx.cwd)}):\n\n${body}\n\n/complaints done <n…|all> when handled.`,
        "info",
      );
    },
  });
}
