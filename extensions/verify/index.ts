import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadConfig, type VerifyConfig } from "./config";
import { allSkippedForMissingTools, isCheckedFile, verify, formatReport, toolchainStatus, type VerifyResult } from "./engine";
import { BeforeStore } from "./before";
import { OPERATING_PROCEDURE } from "./procedure";
import { resetGateClaim, tryClaimGate, registerGateReset } from "../shared/gate-orchestrator";
import { projectEditPath, isEditTool } from "../shared/edit-tools";
import { classifyVerifyFailure, formatClassifiedFailure } from "../shared/failure-classify";
import { detectStacks, formatStackDoctorLines } from "../shared/stack-detect";
import { withGateWorkingMessage } from "../shared/working-status";
import { markFromVerifyPass } from "../plan/marks";
import { attemptNotes, giveUpNote, RepeatTracker } from "../shared/gate-messages";
import { registerSkipCommand, registerSkipHandler, skipAwareSignal, skipMark, skippedSince } from "../shared/gate-skip";
import { checksOff } from "../shared/playtest";

/** Custom session-entry type used to persist verify state across /resume + reload. */
const STATE_TYPE = "foundation-verify-state";

interface PersistedState {
  changedFiles?: string[];
  fixAttempts?: number;
}

export default function (pi: ExtensionAPI) {
  registerGateReset(pi);

  // Per-session state.
  const changedFiles = new Set<string>();
  let fixAttempts = 0;
  const repeats = new RepeatTracker();
  let configCache: VerifyConfig | null = null;

  function cfg(ctx: ExtensionContext): VerifyConfig {
    if (!configCache) configCache = loadConfig(ctx.cwd);
    return configCache;
  }

  // The project before the model's change, to tell its failures from ones already there.
  let beforeStore: BeforeStore | null = null;
  function before(ctx: ExtensionContext): BeforeStore {
    if (!beforeStore) beforeStore = new BeforeStore(ctx.cwd);
    return beforeStore;
  }
  function beforeWorld(ctx: ExtensionContext) {
    const config = cfg(ctx);
    return before(ctx).world((abs) => isCheckedFile(config, abs));
  }
  /** Stop tracking the current change: its checks are settled. */
  function settle(ctx: ExtensionContext) {
    changedFiles.clear();
    fixAttempts = 0;
    repeats.reset();
    persist();
    before(ctx).clear();
  }
  /** Tell the user, once, what was already failing — it no longer blocks, but they should know. */
  function reportPreexisting(ctx: ExtensionContext, result: VerifyResult) {
    const old = result.checks.flatMap((c) => (c.status === "pass" && c.preexisting ? c.preexisting : []));
    if (old.length === 0 || !ctx.hasUI) return;
    const shown = old.slice(0, 5).join(", ");
    ctx.ui.notify(
      `Verify: ${old.length} failure${old.length === 1 ? " was" : "s were"} already there before this change — not blocking: ${shown}${old.length > 5 ? ", …" : ""}. /verify project shows everything.`,
      "info",
    );
  }

  // Persist in-flight state to the session (a custom entry — NOT sent to the LLM)
  // so /resume and reload keep guarding edits that never reached their gate.
  function persist() {
    pi.appendEntry<PersistedState>(STATE_TYPE, { changedFiles: [...changedFiles], fixAttempts });
  }

  // /skip: forget the checks pending for the current changes (the next edit re-arms them).
  registerSkipCommand(pi);
  registerSkipHandler("verify", () => {
    if (changedFiles.size === 0) return null;
    const what = `${changedFiles.size} changed file(s)`;
    changedFiles.clear();
    fixAttempts = 0;
    repeats.reset();
    persist();
    beforeStore?.clear();
    return what;
  });

  // 0) Warn at startup if the toolchain for an enabled language is missing,
  //    so the verifier is never silently a no-op.
  pi.on("session_start", async (_event, ctx) => {
    // Restore verify state from the latest persisted entry on this branch, so a
    // turn interrupted before its gate is still tracked after /resume or reload.
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === STATE_TYPE) {
        const data = entry.data as PersistedState | undefined;
        changedFiles.clear();
        for (const f of data?.changedFiles ?? []) changedFiles.add(f);
        fixAttempts = data?.fixAttempts ?? 0;
      }
    }
    beforeStore = null; // a new session may be in another folder
    if (before(ctx).recover() && ctx.hasUI) {
      ctx.ui.notify("Verify: Pi stopped while checking the project without the last change — the changed files are back as the model left them.", "warning");
    }

    if (!ctx.hasUI) return;
    const status = await toolchainStatus(ctx.cwd, cfg(ctx));
    const missing = status.filter((s) => !s.ok);
    if (missing.length === 0) return;
    const lines = missing.map((s) => `  - ${s.name}: ${s.hint}`);
    ctx.ui.notify(
      `Foundation verifier: missing toolchain — these checks will be SKIPPED:\n${lines.join("\n")}\nRun /doctor for details.`,
      "warning",
    );
  });

  // 1) Inject the operating procedure and reset per-task state at the start of each prompt.
  pi.on("before_agent_start", async (event, ctx) => {
    resetGateClaim();
    configCache = null;
    fixAttempts = 0;
    repeats.reset();
    // With the gate active, the gate clears changedFiles when checks pass, so we
    // keep them across prompts (an interrupted task stays tracked). Without a
    // gate nothing would ever clear them, so reset per prompt.
    if (!cfg(ctx).blocking) {
      changedFiles.clear();
      persist();
      before(ctx).clear();
    }
    if (changedFiles.size === 0) before(ctx).clear(); // nothing pending: a new change starts here
    before(ctx).start();
    if (checksOff()) return; // playtest mode or a Draft run: no checks
    return {
      systemPrompt: `${event.systemPrompt}\n\n${OPERATING_PROCEDURE}`,
    };
  });

  // Keep each file as it was before its first edit (the edit has not run yet).
  pi.on("tool_call", async (event, ctx) => {
    if (checksOff() || !isEditTool(event.toolName)) return;
    const p = projectEditPath("input" in event ? event.input : undefined, ctx.cwd);
    if (p) before(ctx).capture(p);
  });

  // 2) Auto-verify (lint only) after each edit, returned inline as the edit's result.
  pi.on("tool_result", async (event, ctx) => {
    if (checksOff()) return; // playtest mode or a Draft run: no checks
    if (!isEditTool(event.toolName)) return;
    const p = projectEditPath(event.input, ctx.cwd);
    if (p && !changedFiles.has(p)) {
      changedFiles.add(p);
      persist();
    }
    if (event.isError) return; // the edit itself failed; nothing to add

    const config = cfg(ctx);
    if (!config.verifyOnEdit || !p) return;

    const result = await verify(ctx.cwd, [p], config, ["lint"], ctx.signal, undefined, beforeWorld(ctx));
    if (!result.failed) return;

    // Not isError: the edit DID apply. Flagging the edit as failed makes small models
    // redo the same edit (old text no longer matches → a real error → confusion).
    const report = formatReport(result);
    const note =
      `\n\n[foundation verifier] The edit to ${p} was applied. Lint now reports problems in that file — ` +
      `fix them next (do not repeat the edit you just made):\n${report}`;
    return {
      content: [...event.content, { type: "text", text: note }],
    };
  });

  // 3) Hard gate: do not let the agent settle idle while full verification fails.
  pi.on("agent_end", async (_event, ctx) => {
    if (checksOff()) return; // playtest mode or a Draft run: no checks
    configCache = null; // a config written during the run counts now, not at the next prompt
    const config = cfg(ctx);
    if (!config.blocking) return;
    // Files changed without an edit tool (bash, a script) are part of the change too.
    const world = beforeWorld(ctx);
    const tracked = new Set([...changedFiles].map((f) => path.resolve(ctx.cwd, f).toLowerCase()));
    for (const f of world?.foundChanged ?? []) if (!tracked.has(f.toLowerCase())) changedFiles.add(f);
    if (changedFiles.size === 0) return;

    await withGateWorkingMessage(ctx, "Verifying (lint/tests) — inference idle · /skip to move on", async (status) => {
      const mark = skipMark();
      const result = await verify(
        ctx.cwd,
        [...changedFiles],
        config,
        undefined,
        skipAwareSignal("verify", ctx.signal),
        (label) => status.step(label),
        world,
      );
      if (skippedSince(mark, "verify")) return; // the user moved on: /skip already cleared the state
      if (ctx.signal?.aborted) return; // user cancelled the turn — leave state intact

      if (!result.failed) {
        // Checks pass → these files are confirmed; stop tracking them.
        reportPreexisting(ctx, result);
        settle(ctx);
        // Plan items proven by the suite, that the model said it was building, are done.
        const changed = markFromVerifyPass(ctx.cwd);
        if (changed.length && ctx.hasUI) ctx.ui.notify(`Plan: ${changed.join(", ")}.`, "info");
        return;
      }

      const report = formatReport(result);
      const classified = classifyVerifyFailure(report);

      if (fixAttempts >= config.maxFixAttempts) {
        ctx.ui.notify(
          `Verification still failing after ${config.maxFixAttempts} attempts — stopping the fix loop. Run /verify to see details.`,
          "error",
        );
        // The model's last reply may claim success; make sure its next turn knows otherwise.
        pi.sendMessage(
          { customType: "foundation-gate", content: giveUpNote("verify", fixAttempts, classified.evidence), display: true },
          { deliverAs: "nextTurn" },
        );
        // Give up cleanly so the failure doesn't re-fire on every later turn.
        settle(ctx);
        return;
      }

      if (!tryClaimGate("verify")) return;

      fixAttempts += 1;
      persist();
      const notes = attemptNotes(fixAttempts, config.maxFixAttempts, repeats.repeated(report));
      const message = formatClassifiedFailure(
        classified,
        `Verification failed (attempt ${fixAttempts}/${config.maxFixAttempts}). ` +
          `You must fix these before finishing — do not stop while checks fail.` +
          (notes ? `\n${notes}` : ""),
      );
      // Re-trigger a fix turn. sendUserMessage always triggers a turn; deliverAs
      // "followUp" delivers it once the agent has settled (the agent_end moment).
      pi.sendUserMessage(message, { deliverAs: "followUp" });
    });
  });

  // 4) Explicit verify tool the model can call on demand.
  pi.registerTool({
    name: "verify",
    label: "Verify",
    description:
      "Run lint and tests on the project (or on the files changed so far) and return the results. " +
      "Use this to confirm your work actually passes before concluding.",
    promptSnippet: "Run lint + tests to confirm changes pass",
    promptGuidelines: ["Call verify before telling the user a task is complete."],
    parameters: Type.Object({
      scope: Type.Optional(
        Type.String({
          description: "'changed' (default) verifies files changed this task; 'project' verifies everything.",
        }),
      ),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      configCache = null; // re-read: the model may have just written verify.config.json
      const config = cfg(ctx);
      const files = params.scope === "project" ? [] : [...changedFiles];
      // "project" is the whole truth, old failures included; "changed" judges the change.
      const result = await verify(ctx.cwd, files, config, undefined, signal, undefined, params.scope === "project" ? null : beforeWorld(ctx));
      const report = formatReport(result);
      const allSkipped = files.length > 0 && allSkippedForMissingTools(result);
      return {
        content: [{ type: "text", text: report }],
        details: { failed: result.failed, ran: result.ran, allSkipped },
        isError: result.failed || allSkipped,
      };
    },
  });

  // 5) User command: /verify — run it and, if failing, kick a fix turn.
  pi.registerCommand("verify", {
    description: "Run the foundation verifier (lint + tests) on changed files",
    handler: async (args, ctx) => {
      const config = cfg(ctx);
      const files = args.trim() === "project" ? [] : [...changedFiles];
      const result = await verify(ctx.cwd, files, config, undefined, undefined, undefined, args.trim() === "project" ? null : beforeWorld(ctx));
      const report = formatReport(result);
      if (result.failed) {
        ctx.ui.notify("Verification failed — sending failures to the agent to fix.", "error");
        pi.sendUserMessage(`Verification failed. Fix these:\n\n${report}`);
      } else {
        ctx.ui.notify(result.ran ? "Verification passed." : "No applicable checks.", "info");
      }
    },
  });

  // 6) User command: /doctor — check the client toolchain for enabled languages.
  pi.registerCommand("doctor", {
    description: "Check that the verifier's toolchain is installed on this client",
    handler: async (_args, ctx) => {
      const status = await toolchainStatus(ctx.cwd, cfg(ctx));
      const lines = status.map((s) => `${s.ok ? "[ok]" : "[missing]"} ${s.name}${s.ok ? "" : ` — ${s.hint}`}`);
      const stackLines = formatStackDoctorLines(detectStacks(ctx.cwd));
      ctx.ui.notify(
        `${stackLines.join("\n")}\n\nToolchain:\n${lines.join("\n")}`,
        status.every((s) => s.ok) ? "info" : "warning",
      );
    },
  });
}
