import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { autopilotRunning } from "../plan/marks";
import { loadConfig as loadPlanConfig } from "../plan/config";

/**
 * Someone is at the keyboard to answer a question: there is a UI, and no autopilot run is going
 * on alone. Autopilot is unattended — a question during a run stops it until someone answers,
 * so with a run going every question takes its no-one-to-ask path.
 */
export function someoneThere(ctx: Pick<ExtensionContext, "hasUI" | "cwd">): boolean {
  return ctx.hasUI && !autopilotRunning(ctx.cwd, loadPlanConfig(ctx.cwd).blueprintPath);
}
