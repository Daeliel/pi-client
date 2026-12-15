import { clipMiddle, plainOutputEnv, stripAnsi } from "../shared/output";
import * as fs from "node:fs";
import * as path from "node:path";
import { DEFAULT_CONFIG, persistScenariosSetting, type ScenariosConfig, type RunnerConfig } from "./config";
import type { ScenarioDefinition, ScenarioCheckResult, ScenariosRunResult } from "./types";
import {
  buildPlaywrightConfigTemplate,
  CONSOLE_CAPTURE_HELPER_TEMPLATE,
  CONSOLE_CAPTURE_HELPER_VERSION,
  CANVAS_INTERACTION_HELPER_TEMPLATE,
  CANVAS_INTERACTION_HELPER_VERSION,
} from "./templates";
import { findScenarioOutputScreenshots, keepFailureArtifacts, pruneTestResults, repointArtifactPaths } from "./vision";
import { clearPlaywrightCliCache, resolvePlaywrightCli } from "./playwright-cli";
import { collectPreflightWarnings } from "./preflight";
import { ensureMotionHelper } from "./motion-helper";
import { hasBlockingSpecWarnings, scanSpecFileContent, formatSpecPatternWarnings } from "./spec-audit";
import { detectStacks } from "../shared/stack-detect";
import { runCommand, shellQuote } from "../shared/run-command";
import { localPython } from "../shared/python";
import { autopilotRunning } from "../plan/marks";
import { loadConfig as loadPlanConfig } from "../plan/config";

interface RunOutput {
  code: number;
  out: string;
  timedOut: boolean;
  aborted: boolean;
}

async function run(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<RunOutput> {
  // Abort (Esc, /skip) and timeouts stop the whole process tree — a Playwright run left
  // behind keeps the browser and the port busy.
  const r = await runCommand(command, { cwd, timeoutMs, signal, env: plainOutputEnv() });
  return { ...r, out: stripAnsi(r.out) };
}

const toolCache = new Map<string, boolean>();
async function hasTool(probe: string, cwd: string): Promise<boolean> {
  const cached = toolCache.get(probe);
  if (cached !== undefined) return cached;
  const r = await run(probe, cwd, 15000);
  const ok = r.code === 0;
  toolCache.set(probe, ok);
  return ok;
}

/** The project's own interpreter (venv, python_embeded) when it has one, else PATH Python. */
async function pythonCmd(cwd: string): Promise<string | null> {
  return localPython(cwd) ?? (await pathPython(cwd));
}

let cachedPython: string | null | undefined;
async function pathPython(cwd: string): Promise<string | null> {
  if (cachedPython !== undefined) return cachedPython;
  for (const candidate of ["python", "python3", "py"]) {
    if (await hasTool(`${candidate} --version`, cwd)) {
      cachedPython = candidate;
      return candidate;
    }
  }
  cachedPython = null;
  return null;
}

function prepareCommand(
  template: string,
  py: string | null,
  files: string[],
  playwrightConfig?: string,
  playwrightCli = "playwright",
): string {
  const fileArg = files.map((f) => shellQuote(f)).join(" ");
  let command = template
    .replace(/\{py\}/g, py ?? "python")
    // Function replacers: a `$` in a file name must not be read as a replacement pattern.
    .replace(/\{files\}/g, () => fileArg || ".")
    .replace(/\{config\}/g, () => playwrightConfig ?? ".pi/playwright.config.ts")
    .replace(/\{pw\}/g, playwrightCli);
  if (playwrightCli !== "playwright") {
    command = command.replace(/^playwright(?=\s)/, playwrightCli);
  }
  return command;
}

/** Script specs in JavaScript or TypeScript: Node runs them (node:test), not python. */
const NODE_SPEC = /\.(m|c)?(js|ts)$/i;
export const NODE_SCRIPT_RUNNER: RunnerConfig = { enabled: true, command: "node --test {files}", probe: "node --version" };

export function runnerForKind(config: ScenariosConfig, kind: ScenarioDefinition["kind"], testFile = ""): RunnerConfig {
  if (kind === "web") return config.web;
  if (kind === "api") return config.api;
  // The default script runner is python; a .js/.ts spec under it would be read as python and fail
  // with a syntax error. A runner the user configured is kept as it is.
  const s = config.script;
  const isDefault = s.command === DEFAULT_CONFIG.script.command && s.probe === DEFAULT_CONFIG.script.probe;
  if (isDefault && NODE_SPEC.test(testFile)) return { ...NODE_SCRIPT_RUNNER, enabled: s.enabled };
  return s;
}

function resolveTestPath(cwd: string, testFile: string): string {
  return path.isAbsolute(testFile) ? testFile : path.join(cwd, testFile);
}

export function ensureScenariosDir(cwd: string, config: ScenariosConfig): void {
  const dir = path.join(cwd, config.scenariosDir);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/** True when the project lists @playwright/test, which web specs import. Null: no readable package.json. */
function hasPlaywrightDep(cwd: string): boolean | null {
  const pkgPath = path.join(cwd, "package.json");
  if (!fs.existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    return Boolean({ ...pkg.dependencies, ...pkg.devDependencies }["@playwright/test"]);
  } catch {
    return null;
  }
}

/** Projects where @playwright/test was installed in this process. */
const playwrightAdded = new Set<string>();

/** Record that @playwright/test was installed in this project (also used by tests). */
export function markPlaywrightAdded(cwd: string): void {
  playwrightAdded.add(path.resolve(cwd));
  // A runner found before the install (often the global one) would now clash with the project's copy.
  clearPlaywrightCliCache();
}

/** Who may be asked before the project's dependencies are changed. */
export interface InstallAsker {
  hasUI: boolean;
  ui: { confirm(title: string, message: string): Promise<boolean> };
}

/** Projects whose browser for Playwright is known to be there, in this process. */
const browserReady = new Set<string>();
/** Projects where getting Playwright failed in this process: told once, not tried again. */
const setupFailed = new Map<string, string>();

const NO_WORKAROUND =
  "Do not install or link it another way (no global copy, no link from outside the project, no package.json somewhere else). " +
  'If this is not a web page (a command-line tool, a library), define the scenarios with kind "script" instead: a .js/.ts spec runs with node --test. ' +
  "Otherwise tell the user what is missing.";

/** A package name npm accepts, from the project folder's name. */
export function packageNameFor(cwd: string): string {
  return path.basename(path.resolve(cwd)).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[._-]+/, "").replace(/[._-]+$/, "").slice(0, 200) || "project";
}

/**
 * The browser this project's Playwright drives. `playwright install` fetches the exact build its
 * version needs into Playwright's shared folder, where versions sit side by side; when that build
 * is already there it downloads nothing. Once per project per process.
 */
async function ensureBrowser(cwd: string, run: Runner): Promise<string | null> {
  const key = path.resolve(cwd);
  if (browserReady.has(key)) return null;
  const r = await run("npx --no-install playwright install chromium", { cwd, timeoutMs: 900000, maxOutputBytes: 1024 * 1024 });
  if (r.code === 0 && !r.timedOut && !r.aborted) {
    browserReady.add(key);
    return /download/i.test(r.out) ? "installed the browser for this project's Playwright version" : null;
  }
  const note = `The browser for this project's Playwright could not be installed (npx playwright install chromium): ${stripAnsi(r.out).trim().slice(-800) || "it failed"}. Web specs cannot run until it is. ${NO_WORKAROUND}`;
  setupFailed.set(key, note);
  return note;
}

/**
 * Web specs import @playwright/test from the project, and Playwright needs its browser. This
 * gets both, once: the package as a dev dependency (with a minimal package.json when the project
 * has none) and the browser that matches its version. Changing the project is asked first
 * (`installPlaywright` "ask", the default), done without asking ("always", and always during
 * autopilot: a question would stop the run), or left to the user ("never"; a "no" is remembered
 * for the project). A failure is reported once per session, not retried. Returns a note for the
 * model, or null when everything is in place.
 */
/** How commands are run: tests pass their own, so nothing is downloaded. */
type Runner = (command: string, opts: { cwd: string; timeoutMs: number; maxOutputBytes: number }) => Promise<{ code: number | null; out: string; timedOut?: boolean; aborted?: boolean }>;

export async function ensurePlaywrightProjectDeps(
  cwd: string,
  config?: ScenariosConfig,
  asker?: InstallAsker,
  run: Runner = runCommand,
): Promise<string | null> {
  const key = path.resolve(cwd);
  const failed = setupFailed.get(key);
  if (failed) return failed;
  const pkgPath = path.join(cwd, "package.json");
  const installed = () => fs.existsSync(path.join(cwd, "node_modules", "@playwright", "test", "package.json"));
  const has = hasPlaywrightDep(cwd);
  if (has === null && fs.existsSync(pkgPath)) return `could not read package.json — fix it, then web specs can use @playwright/test. ${NO_WORKAROUND}`;

  // Already the project's: in node_modules (listed or not), or listed and not installed yet (a fresh clone).
  if (installed()) return ensureBrowser(cwd, run);
  if (has === true) {
    const r = await run("npm install", { cwd, timeoutMs: 600000, maxOutputBytes: 4 * 1024 * 1024 });
    if (r.code !== 0 || r.timedOut || r.aborted || !installed()) {
      const note = `package.json lists @playwright/test but npm install failed: ${stripAnsi(r.out).trim().slice(-1200) || "npm install failed"}. ${NO_WORKAROUND}`;
      setupFailed.set(key, note);
      return note;
    }
    return ensureBrowser(cwd, run);
  }

  // Added once in this session and gone again: something removed it on purpose (often a "no
  // dependencies" rule). Asking and installing again would only start a tug of war.
  if (playwrightAdded.has(key)) {
    return `@playwright/test was added to this project earlier with the user's OK and has since been removed from package.json, so it was not added again. Web specs need it. ${NO_WORKAROUND}`;
  }

  const policy = config?.installPlaywright ?? "ask";
  const manual = `@playwright/test is not in this project — web specs cannot import it until the user runs: npm install -D @playwright/test, then npx playwright install chromium. ${NO_WORKAROUND}`;
  if (policy === "never") return manual;
  const newPackage = !fs.existsSync(pkgPath);
  // During autopilot nobody is watching: a question here stops the run until someone answers.
  // Starting autopilot is the go-ahead to build, and a dev dependency in the project is part of that.
  const unattended = autopilotRunning(cwd, loadPlanConfig(cwd).blueprintPath);
  if (policy === "ask" && !unattended) {
    if (!asker?.hasUI) return manual;
    const yes = await asker.ui.confirm(
      "Add Playwright to this project?",
      "Web acceptance specs use Playwright. Install it here as a dev dependency, with the browser it drives? " +
        (newPackage ? "The project has no package.json yet, so a minimal one is created. " : "This changes package.json and the lock file. ") +
        "No is remembered for this project.",
    );
    if (!yes) {
      persistScenariosSetting(cwd, { installPlaywright: "never" });
      return manual;
    }
  }

  if (newPackage) fs.writeFileSync(pkgPath, `${JSON.stringify({ name: packageNameFor(cwd), private: true }, null, 2)}\n`, "utf8");
  const r = await run("npm install -D @playwright/test", { cwd, timeoutMs: 600000, maxOutputBytes: 4 * 1024 * 1024 });
  if (r.code !== 0 || r.timedOut || r.aborted || !installed()) {
    const note = `npm install -D @playwright/test failed: ${stripAnsi(r.out).trim().slice(-1200) || "npm install failed"}. ${NO_WORKAROUND}`;
    setupFailed.set(key, note);
    return note;
  }
  markPlaywrightAdded(cwd);
  const browser = await ensureBrowser(cwd, run);
  if (browser && setupFailed.has(key)) return browser;
  const how = unattended && policy === "ask" ? " (autopilot is running, so it was not asked)" : "";
  return [`installed @playwright/test in the project${newPackage ? " (with a new minimal package.json)" : ""}${how}`, browser].filter(Boolean).join("; ");
}

export function ensureConsoleCaptureHelper(cwd: string, config: ScenariosConfig): boolean {
  const relHelper = path.join(config.scenariosDir, "helpers/console-capture.ts");
  const absHelper = path.join(cwd, relHelper);
  if (fs.existsSync(absHelper)) {
    const existing = fs.readFileSync(absHelper, "utf8");
    if (existing.includes(CONSOLE_CAPTURE_HELPER_VERSION)) return false;
  } else {
    fs.mkdirSync(path.dirname(absHelper), { recursive: true });
  }
  fs.writeFileSync(absHelper, CONSOLE_CAPTURE_HELPER_TEMPLATE, "utf8");
  return true;
}

export function ensureCanvasInteractionHelper(cwd: string, config: ScenariosConfig): boolean {
  const relHelper = path.join(config.scenariosDir, "helpers/canvas-interaction.ts");
  const absHelper = path.join(cwd, relHelper);
  if (fs.existsSync(absHelper)) {
    const existing = fs.readFileSync(absHelper, "utf8");
    if (existing.includes(CANVAS_INTERACTION_HELPER_VERSION)) return false;
  } else {
    fs.mkdirSync(path.dirname(absHelper), { recursive: true });
  }
  fs.writeFileSync(absHelper, CANVAS_INTERACTION_HELPER_TEMPLATE, "utf8");
  return true;
}

export function ensureWebScaffold(
  cwd: string,
  config: ScenariosConfig,
  scenarios: ScenarioDefinition[],
): string[] {
  if (!scenarios.some((s) => s.kind === "web")) return [];

  ensureScenariosDir(cwd, config);
  const created: string[] = [];

  const relConfig = config.playwrightConfig;
  const absConfig = path.join(cwd, relConfig);
  if (!fs.existsSync(absConfig)) {
    fs.mkdirSync(path.dirname(absConfig), { recursive: true });
    const detection = detectStacks(cwd);
    fs.writeFileSync(absConfig, buildPlaywrightConfigTemplate(detection.playwright), "utf8");
    created.push(relConfig);
  }

  if (ensureConsoleCaptureHelper(cwd, config)) {
    created.push(path.join(config.scenariosDir, "helpers/console-capture.ts").replace(/\\/g, "/"));
  }

  if (ensureCanvasInteractionHelper(cwd, config)) {
    created.push(path.join(config.scenariosDir, "helpers/canvas-interaction.ts").replace(/\\/g, "/"));
  }

  if (ensureMotionHelper(cwd, config.scenariosDir)) {
    created.push(path.join(config.scenariosDir, "helpers/motion.ts").replace(/\\/g, "/"));
  }

  return created;
}

/** A test path that leaves the project folder (absolute elsewhere, or `../…`). */
export function outsideProject(cwd: string, testFile: string): boolean {
  const rel = path.relative(path.resolve(cwd), path.resolve(cwd, testFile.trim()));
  return rel === "" || rel.startsWith("..") || path.isAbsolute(rel);
}

export function validateDefinitions(
  cwd: string,
  scenarios: ScenarioDefinition[],
): { valid: ScenarioDefinition[]; errors: string[] } {
  const errors: string[] = [];
  const seen = new Set<string>();
  const valid: ScenarioDefinition[] = [];

  for (const s of scenarios) {
    if (!s.id?.trim()) {
      errors.push("Each scenario needs a non-empty id.");
      continue;
    }
    if (seen.has(s.id)) {
      errors.push(`Duplicate scenario id: ${s.id}`);
      continue;
    }
    seen.add(s.id);
    if (!s.title?.trim()) errors.push(`Scenario ${s.id}: title is required.`);
    if (!s.steps?.trim()) errors.push(`Scenario ${s.id}: steps are required.`);
    if (!s.testFile?.trim()) errors.push(`Scenario ${s.id}: testFile is required.`);
    else if (outsideProject(cwd, s.testFile)) {
      errors.push(`Scenario ${s.id}: testFile ${s.testFile} is outside the project — use a path inside it (e.g. .pi/scenarios/${s.id}.spec.ts).`);
      continue;
    }
    if (!["web", "api", "script"].includes(s.kind)) {
      errors.push(`Scenario ${s.id}: kind must be web, api, or script.`);
      continue;
    }
    valid.push(s);
  }
  return { valid, errors };
}

export interface ScenarioProgress {
  /** 1-based index of the scenario about to run. */
  index: number;
  total: number;
  scenario: ScenarioDefinition;
  passed: number;
  failed: number;
}

/** "Scenario 3/10: room-type-cycling (2 passed, 0 failed)". */
export function formatScenarioProgress(p: ScenarioProgress): string {
  const tally = p.index > 1 ? ` (${p.passed} passed, ${p.failed} failed)` : "";
  return `Scenario ${p.index}/${p.total}: ${p.scenario.id}${tally}`;
}

export async function runScenarios(
  cwd: string,
  scenarios: ScenarioDefinition[],
  config: ScenariosConfig,
  signal?: AbortSignal,
  filterIds?: Set<string>,
  onProgress?: (progress: ScenarioProgress) => void,
): Promise<ScenariosRunResult> {
  const checks: ScenarioCheckResult[] = [];
  const missingFiles: string[] = [];
  const py = await pythonCmd(cwd);
  const pw = await resolvePlaywrightCli(cwd);

  const selected = filterIds ? scenarios.filter((s) => filterIds.has(s.id)) : scenarios;
  const hasWeb = selected.some((s) => s.kind === "web");
  const runStarted = Date.now();
  const preflightWarnings = hasWeb ? collectPreflightWarnings(cwd, config) : [];
  if (hasWeb) {
    ensureConsoleCaptureHelper(cwd, config);
    ensureCanvasInteractionHelper(cwd, config);
  }
  if (hasWeb && config.visionOnFailure) {
    pruneTestResults(cwd, config);
  }

  for (const [i, scenario] of selected.entries()) {
    onProgress?.({
      index: i + 1,
      total: selected.length,
      scenario,
      passed: checks.filter((c) => c.status === "pass").length,
      failed: checks.filter((c) => c.status === "fail").length,
    });
    const absPath = resolveTestPath(cwd, scenario.testFile);
    if (!fs.existsSync(absPath)) {
      missingFiles.push(scenario.testFile);
      checks.push({
        scenarioId: scenario.id,
        title: scenario.title,
        testFile: scenario.testFile,
        kind: scenario.kind,
        status: "fail",
        output: "",
        reason:
          "test file missing — create it and implement the flow (renamed or removed it? call define_scenarios with the current list)",
      });
      continue;
    }

    const runner = runnerForKind(config, scenario.kind, scenario.testFile);
    if (runner.enabled === false) {
      checks.push({
        scenarioId: scenario.id,
        title: scenario.title,
        testFile: scenario.testFile,
        kind: scenario.kind,
        status: "skip",
        output: "",
        reason: `${scenario.kind} runner disabled in config`,
      });
      continue;
    }

    if (runner.probe) {
      const pwCli = scenario.kind === "web" ? pw : "playwright";
      const probeCmd = prepareCommand(runner.probe, py, [scenario.testFile], config.playwrightConfig, pwCli);
      if (!(await hasTool(probeCmd, cwd))) {
        checks.push({
          scenarioId: scenario.id,
          title: scenario.title,
          testFile: scenario.testFile,
          kind: scenario.kind,
          status: "skip",
          output: "",
          reason: `toolchain missing (probe failed: \`${probeCmd}\`) — run /scenarios doctor`,
        });
        continue;
      }
    }

    const pwCli = scenario.kind === "web" ? pw : "playwright";
    const command = prepareCommand(runner.command, py, [scenario.testFile], config.playwrightConfig, pwCli);
    const rel = path.relative(cwd, absPath) || scenario.testFile;
    const result = await run(command, cwd, config.timeoutMs, signal);

    if (result.aborted) {
      return { ran: false, failed: false, missingFiles, checks };
    }

    // Keep this scenario's evidence before the next one's run deletes it, and point at the copy.
    const kept = scenario.kind === "web" ? keepFailureArtifacts(cwd, config, scenario.id, result.code !== 0) : null;
    const screenshots = kept && config.visionOnFailure ? kept.screenshots : undefined;
    let output = kept ? repointArtifactPaths(result.out, cwd, config, kept.dir) : result.out;
    if (kept) {
      output += `\n\nEvidence of this failure is kept in ${kept.dir}/ (Playwright empties test-results on every run — look there, not elsewhere).`;
      if (kept.errorContext) output += `\nPlaywright's error context (the page when it failed):\n${clipMiddle(kept.errorContext, 1500)}`;
    }

    checks.push({
      scenarioId: scenario.id,
      title: scenario.title,
      testFile: rel,
      kind: scenario.kind,
      status: result.code === 0 ? "pass" : "fail",
      output,
      reason: result.timedOut ? "timed out" : result.code !== 0 ? `exit ${result.code}` : undefined,
      screenshots,
    });
  }

  const allScreenshots = checks.flatMap((c) => c.screenshots ?? []);
  const uniqueScreenshots = [...new Set(allScreenshots)];

  const hasPass = checks.some((c) => c.status === "pass");
  const outputScreenshots =
    hasWeb && hasPass && config.visionOnPass
      ? findScenarioOutputScreenshots(cwd, config, runStarted - 1000)
      : undefined;

  const ran = checks.some((c) => c.status === "pass" || c.status === "fail");

  const canvasProject = hasWeb && detectStacks(cwd).stacks.includes("flutter");
  const weakSpecWarnings =
    config.failOnWeakSpec !== false
      ? checks.flatMap((c) => {
          if (c.status !== "pass" || c.kind !== "web") return [];
          const abs = resolveTestPath(cwd, c.testFile);
          if (!fs.existsSync(abs)) return [];
          try {
            const text = fs.readFileSync(abs, "utf8");
            return scanSpecFileContent(c.testFile.replace(/\\/g, "/"), text, { canvasProject, blind: config.modelBlind, requireAssertion: true });
          } catch {
            return [];
          }
        })
      : [];

  const failed =
    missingFiles.length > 0 ||
    checks.some((c) => c.status === "fail") ||
    (checks.length > 0 && !checks.some((c) => c.status === "pass")) ||
    (config.failOnWeakSpec !== false && hasBlockingSpecWarnings(weakSpecWarnings));

  return {
    ran,
    failed,
    missingFiles,
    checks,
    screenshots: uniqueScreenshots.length ? uniqueScreenshots : undefined,
    outputScreenshots: outputScreenshots?.length ? outputScreenshots : undefined,
    preflightWarnings: preflightWarnings.length ? preflightWarnings : undefined,
    weakSpecWarnings: weakSpecWarnings.length ? weakSpecWarnings : undefined,
  };
}

export function formatReport(result: ScenariosRunResult, scenarios: ScenarioDefinition[]): string {
  if (scenarios.length === 0) {
    return "No acceptance scenarios defined. Call define_scenarios with user-visible flows before finishing.";
  }

  const lines: string[] = [];
  if (result.preflightWarnings?.length) {
    for (const w of result.preflightWarnings) lines.push(w);
    lines.push("");
  }
  if (result.missingFiles.length > 0) {
    lines.push("Missing test files:");
    for (const f of result.missingFiles) lines.push(`  - ${f}`);
    lines.push("");
  }

  for (const c of result.checks) {
    const icon = c.status === "pass" ? "PASS" : c.status === "fail" ? "FAIL" : "SKIP";
    const suffix = c.reason ? ` (${c.reason})` : "";
    lines.push(`[${icon}] ${c.scenarioId}: ${c.title} — ${c.testFile}${suffix}`);
    if (c.status === "fail" && c.output) {
      lines.push(clipMiddle(c.output, 4000));
    }
    if (c.status === "fail" && c.screenshots?.length) {
      lines.push(`  screenshots: ${c.screenshots.length} captured (attached when visionOnFailure is on)`);
    }
  }

  if (result.screenshots?.length) {
    lines.push("", `${result.screenshots.length} failure screenshot(s) available for review.`);
  }

  if (result.outputScreenshots?.length) {
    lines.push("", `${result.outputScreenshots.length} spec output screenshot(s) from .pi/scenarios/output/ (attached when visionOnPass is on).`);
  }

  if (result.weakSpecWarnings?.length) {
    lines.push("", ...formatSpecPatternWarnings(result.weakSpecWarnings));
    if (hasBlockingSpecWarnings(result.weakSpecWarnings)) {
      lines.push("", "FAIL: Playwright exited 0 but spec proof is too weak — fix patterns above and re-run.");
    }
  }

  if (lines.length === 0) return "No scenario checks ran.";
  const skipCount = result.checks.filter((c) => c.status === "skip").length;
  if (skipCount === result.checks.length && result.checks.length > 0) {
    lines.push("", "WARNING: All scenario checks were SKIPPED — this is NOT a pass. Run /scenarios doctor.");
  }
  return lines.join("\n");
}

export function formatDefinitions(scenarios: ScenarioDefinition[]): string {
  if (scenarios.length === 0) return "(no scenarios defined)";
  return scenarios
    .map(
      (s) =>
        `- ${s.id} [${s.kind}] ${s.title}\n  file: ${s.testFile}\n  steps: ${s.steps.replace(/\n/g, "\n         ")}`,
    )
    .join("\n");
}

export interface ToolStatus {
  name: string;
  ok: boolean;
  hint: string;
}

/** Client toolchain probes for /scenarios doctor and session_start warnings. */
export async function toolchainStatus(cwd: string, config: ScenariosConfig): Promise<ToolStatus[]> {
  if (!config.enabled) return [];
  const out: ToolStatus[] = [];
  const py = await pythonCmd(cwd);
  const pw = await resolvePlaywrightCli(cwd);

  const runners: Array<[string, RunnerConfig]> = [
    ["web (Playwright)", config.web],
    ["api (pytest)", config.api],
    ["script", config.script],
  ];

  for (const [label, runner] of runners) {
    if (runner.enabled === false) continue;
    if (!runner.probe) continue;
    const pwCli = label.startsWith("web") ? pw : "playwright";
    const probe = prepareCommand(runner.probe, py, [], config.playwrightConfig, pwCli);
    const ok = await hasTool(probe, cwd);
    let hint = `ensure \`${probe}\` works`;
    if (label.startsWith("web")) {
      hint = ok
        ? "Playwright ready (local npx when @playwright/test is in the project; global otherwise)"
        : "Run install-on-client.bat, or npm install -D @playwright/test in the project";
    } else if (label.startsWith("api")) {
      hint = py ? `${py} -m pip install pytest httpx` : "Install Python 3 and put it on PATH";
    } else if (!py) {
      hint = "Install Python 3 for script scenarios, or use web/api kinds";
    }
    out.push({ name: label, ok, hint });
  }

  return out;
}
