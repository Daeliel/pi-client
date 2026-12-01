import { describe, it } from "node:test";
import assert from "node:assert/strict";
import complaintsExt, { MAX_PER_RUN, RECORDED, TOOL } from "../extensions/complaints/index";
import { readComplaints } from "../extensions/complaints/store";
import { call, createHarness, reply, seenBy, type FauxResponseStep } from "./harness";

function lastResult(context: unknown): string {
  const last = seenBy(context as never).last as { role?: string; content?: { type: string; text?: string }[] } | undefined;
  return last?.role === "toolResult" ? (last.content ?? []).map((b) => b.text ?? "").join("\n") : "";
}

const report = (n: number) => call(TOOL, { check: "verify", kind: "false failure", what: `failure ${n}`, why: "it was failing before my change" });

describe("complaints in a session", () => {
  it("the model learns it can report a wrong check; a report is recorded, the user is told, and the model is told it passes nothing", async () => {
    const notes: string[] = [];
    const seen: string[] = [];
    let prompt = "";
    const h = await createHarness({ extensions: [complaintsExt], ui: { notify: ((m: string) => void notes.push(m)) as never } });
    try {
      h.faux.setResponses([
        ((c: unknown) => {
          prompt = seenBy(c as never).systemPrompt;
          return report(1);
        }) as FauxResponseStep,
        ((c: unknown) => {
          seen.push(lastResult(c));
          return reply("ok");
        }) as FauxResponseStep,
      ]);
      await h.session.prompt("fix the bug");
      await h.settle();
      assert.match(prompt, /## When a check seems wrong/);
      assert.equal(seen[0], RECORDED);
      assert.ok(notes.some((n) => /The model reports: the verify check — false failure\. \/complaints/.test(n)));
      const saved = readComplaints(h.cwd);
      assert.equal(saved.length, 1);
      assert.equal(saved[0]!.why, "it was failing before my change");
      assert.match(saved[0]!.model, /\//);
    } finally {
      h.dispose();
    }
  });

  it(`more than ${MAX_PER_RUN} reports in one run are not recorded`, async () => {
    const seen: string[] = [];
    const h = await createHarness({ extensions: [complaintsExt] });
    try {
      const steps: FauxResponseStep[] = [report(1)];
      for (let i = 2; i <= MAX_PER_RUN + 1; i++) {
        steps.push(((c: unknown) => {
          seen.push(lastResult(c));
          return report(i);
        }) as FauxResponseStep);
      }
      steps.push(((c: unknown) => {
        seen.push(lastResult(c));
        return reply("ok");
      }) as FauxResponseStep);
      h.faux.setResponses(steps);
      await h.session.prompt("work");
      await h.settle();
      assert.equal(readComplaints(h.cwd).length, MAX_PER_RUN);
      assert.match(seen.at(-1)!, /^Not recorded: 3 reports this run already\. This does not change the check/);
    } finally {
      h.dispose();
    }
  });
});
