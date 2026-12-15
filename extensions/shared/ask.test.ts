import assert from "node:assert/strict";
import test from "node:test";
import { askConfirm, askInput, askSelect } from "./ask";
import { APP_ENTRY } from "./app-events";

function fakes(answer: unknown) {
  const entries: { type: string; data: any }[] = [];
  const dialogs: unknown[][] = [];
  const pi = { appendEntry: (type: string, data: unknown) => entries.push({ type, data }) } as any;
  const reply = async (...args: unknown[]) => {
    dialogs.push(args);
    return answer;
  };
  const ctx = { mode: "rpc", ui: { select: reply, confirm: reply, input: reply } } as any;
  return { pi, ctx, entries, dialogs };
}

test("askSelect sends plain words first, then the same dialog the terminal always had", async () => {
  const f = fakes("v1 only (3 items)");
  const pick = await askSelect(f.pi, f.ctx, "Scope for this run", [
    { value: "v1 only (3 items)", label: "The first version (3 parts)", id: "v1" },
    { value: "everything (5)", label: "Everything (5 parts)" },
  ], { say: "How much should I build now?" });

  assert.equal(pick, "v1 only (3 items)");
  assert.deepEqual(f.dialogs, [["Scope for this run", ["v1 only (3 items)", "everything (5)"]]]);
  const ask = f.entries[0]!;
  assert.equal(ask.type, APP_ENTRY);
  assert.equal(ask.data.kind, "ask");
  assert.equal(ask.data.type, "question");
  assert.equal(ask.data.dialogTitle, "Scope for this run");
  assert.equal(ask.data.say, "How much should I build now?");
  assert.deepEqual(ask.data.options.map((o: any) => [o.id, o.value]), [["v1", "v1 only (3 items)"], ["everything-5-parts", "everything (5)"]]);
});

test("askConfirm marks the confirming option with id yes", async () => {
  const f = fakes(true);
  const ok = await askConfirm(f.pi, f.ctx, "Autopilot checkpoints", "Initialize git?", { say: "Keep save points?", yes: "Yes, keep them" });
  assert.equal(ok, true);
  assert.deepEqual(f.dialogs, [["Autopilot checkpoints", "Initialize git?"]]);
  assert.deepEqual(f.entries[0]!.data.options.map((o: any) => [o.id, o.label]), [["yes", "Yes, keep them"], ["no", "No"]]);
  assert.match(f.entries[0]!.data.detail, /Initialize git\?/);
});

test("askInput is a tell with a placeholder", async () => {
  const f = fakes("90m");
  assert.equal(await askInput(f.pi, f.ctx, "Budget", "90m", { say: "How long can I take?" }), "90m");
  assert.equal(f.entries[0]!.data.type, "tell");
  assert.equal(f.entries[0]!.data.placeholder, "90m");
});

test("a broken app channel never stops the dialog", async () => {
  const f = fakes("x");
  f.pi.appendEntry = () => {
    throw new Error("no channel");
  };
  assert.equal(await askSelect(f.pi, f.ctx, "T", [{ value: "x", label: "X" }], { say: "?" }), "x");
});
