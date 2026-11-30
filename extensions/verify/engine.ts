import { clipMiddle, plainOutputEnv, stripAnsi } from "../shared/output";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { VerifyConfig, LanguageConfig } from "./config";
import { runCommand, shellQuote } from "../shared/run-command";
import { localPython } from "../shared/python";
import type { BeforeWorld } from "./before";
import { describeFailure, parseFailures } from "./failures";
import { spawnSync } from "node:child_process";


export type CheckKind = "lint" | "build" | "test";

export interface CheckResult {
  language: string;
  kind: CheckKind;
  label: string;
  status: "pass" | "fail" | "skip";
  output: string;
  reason?: string;
  /** Failures that were there before the change too (not the model's). */
  preexisting?: string[];
}

export interface VerifyResult {
  ran: boolean;
  failed: boolean;
  checks: CheckResult[];
}

interface RunOutput {
  code: number;
  out: string;
  timedOut: boolean;
  aborted: boolean;
}

async function run(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RunOutput> {
  // Esc / a cancelled turn comes back as aborted — not a real failure. The whole process
  // tree is stopped, not just the shell.
  const r = await runCommand(command, { cwd, timeoutMs, signal, env: plainOutputEnv() });
  return { ...r, out: stripAnsi(r.out) };
}

/**
 * The failed tests in a Playwright run, from its summary ("2 failed" and the lines under it),
 * as file:line targets: `.pi/scenarios/convoy.spec.ts:45`. Empty when the output is not Playwright's.
 */
export function playwrightFailures(out: string): string[] {
  const lines = out.split(/\r?\n/);
  const targets: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*\d+ failed\s*$/.test(lines[i]!)) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const m = lines[j]!.match(/^\s+(?:\[[^\]]+\]\s*›\s*)?(\S+?\.(?:spec|test)\.[cm]?[jt]sx?):(\d+)(?::\d+)?\s*›/);
      if (!m) break;
      targets.push(`${m[1]!.replace(/\\/g, "/")}:${m[2]}`);
    }
  }
  return [...new Set(targets)];
}

/** Rerun failed Playwright tests alone; the ones that pass are load-dependent. Null when there is nothing to say. */
export async function loadDependent(
  out: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
  rerun = (targets: string[]) => `npx playwright test ${targets.map((t) => shellQuote(t)).join(" ")} --workers=1 --reporter=line`,
): Promise<string | null> {
  const targets = playwrightFailures(out);
  if (targets.length === 0 || targets.length > 20) return null;
  const r = await run(rerun(targets), cwd, timeoutMs, signal);
  if (r.aborted || r.timedOut || r.code !== 0) return null;
  return (
    `LOAD-DEPENDENT: ${targets.join(", ")} failed in the full parallel run but pass when run alone (--workers=1). ` +
    "Likely a timing assumption (fixed waits, frame counts, a race with spawning) that breaks when the machine is busy — " +
    "make it wait for the state it needs, or use the app's time hook. Still a failure until it passes in the full run."
  );
}

/** True if a probe command (e.g. "ruff --version") exits 0. Results are cached per probe. */
const toolCache = new Map<string, boolean>();
export async function hasTool(probe: string, cwd: string): Promise<boolean> {
  const cached = toolCache.get(probe);
  if (cached !== undefined) return cached;
  const r = await run(probe, cwd, 15000);
  const ok = r.code === 0;
  toolCache.set(probe, ok);
  return ok;
}

/** The project's own interpreter (venv, python_embeded) when it has one, else PATH Python. */
export async function pythonCmd(cwd: string): Promise<string | null> {
  return localPython(cwd) ?? (await pathPython(cwd));
}

/** Detect the PATH interpreter once (fixes the python/py PATH fragility). */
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

function fileExists(cwd: string, rel: string): boolean {
  try {
    return fs.existsSync(path.join(cwd, rel));
  } catch {
    return false;
  }
}

/** Top-level subfolders under cwd that look like real projects (not loose files). */
function isMultiProjectWorkspace(cwd: string): boolean {
  try {
    let markers = 0;
    for (const entry of fs.readdirSync(cwd, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const child = path.join(cwd, entry.name);
      if (
        fileExists(child, "package.json") ||
        fileExists(child, "pyproject.toml") ||
        fileExists(child, "pytest.ini") ||
        fileExists(child, "go.mod") ||
        fileExists(child, "Cargo.toml")
      ) {
        markers += 1;
      }
    }
    return markers >= 2;
  } catch {
    return false;
  }
}

const PROJECT_MARKERS = ["package.json", "pyproject.toml", "pytest.ini", "setup.py", "go.mod", "Cargo.toml", "pubspec.yaml"];

function isProjectDir(dir: string): boolean {
  if (PROJECT_MARKERS.some((m) => fileExists(dir, m))) return true;
  try {
    return fs.readdirSync(dir).some((f) => /\.(csproj|sln)$/i.test(f));
  } catch {
    return false;
  }
}

/**
 * Walk up from `dir` to `root`; the first project folder (or repository) wins, else the root
 * itself — unless that project's git ignores the folder the change is in.
 */
function nearestProjectDir(dir: string, root: string): string {
  for (let d = dir; ; d = path.dirname(d)) {
    const rel = path.relative(root, d);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return root;
    if (rel === "" || isProjectDir(d) || fileExists(d, ".git")) return d === dir ? d : ownedPart(d, dir);
  }
}

/**
 * A folder the project's git ignores (ComfyUI's custom_nodes/, a vendored copy) is not the
 * project's code, and the project's tests say nothing about it. The change is then checked
 * in the folder just inside the outermost ignored one: custom_nodes/video_factory, not ComfyUI.
 */
const ownedCache = new Map<string, string>();
function ownedPart(project: string, dir: string): string {
  const key = `${project}|${dir}`;
  let owned = ownedCache.get(key);
  if (owned === undefined) {
    owned = findOwnedPart(project, dir);
    ownedCache.set(key, owned);
  }
  return owned;
}

function findOwnedPart(project: string, dir: string): string {
  const between: string[] = []; // `dir` up to, not including, `project`
  for (let d = dir; d !== project; d = path.dirname(d)) between.push(d);
  const rels = between.map((d) => path.relative(project, d).split(path.sep).join("/"));
  // Exit 0: some ignored; 1: none; 128: not a repository, or no git.
  const r = spawnSync("git", ["check-ignore", ...rels], { cwd: project, encoding: "utf8", windowsHide: true, timeout: 10000 });
  if (r.status !== 0) return project;
  const ignored = new Set(r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  for (let i = between.length - 1; i >= 0; i--) {
    if (ignored.has(rels[i]!)) return i === 0 ? between[0]! : between[i - 1]!;
  }
  return project;
}

interface WorkScope {
  cwd: string;
  relFiles: string[];
  /** Short label for reports, e.g. "my-game/" */
  label: string;
}

/**
 * Split changed files into per-subproject scopes so pytest/eslint do not sweep
 * unrelated folders when pi runs from a workspace root (e.g. Various Projects).
 */
export function partitionScopes(piCwd: string, files: string[], isolate: boolean): WorkScope[] {
  const root = path.resolve(piCwd);
  const posix = (p: string) => p.split(path.sep).join("/");
  const buckets = new Map<string, string[]>();
  const add = (dir: string, file: string) => {
    if (!buckets.has(dir)) buckets.set(dir, []);
    buckets.get(dir)!.push(file);
  };

  // A file outside the folder pi started in (another drive, or above it) is checked in its own
  // project: running from pi's folder would lint a path that does not resolve there and let
  // pytest scan a whole drive.
  const inside: string[] = [];
  for (const raw of files) {
    const abs = path.resolve(root, raw);
    const rel = path.relative(root, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      const dir = ownProjectDir(path.dirname(abs));
      add(dir, posix(path.relative(dir, abs)));
    } else {
      inside.push(raw);
    }
  }

  if (!isolate || inside.length === 0) {
    if (inside.length > 0 || buckets.size === 0) {
      if (!buckets.has(root)) buckets.set(root, []);
      for (const f of inside) buckets.get(root)!.push(path.isAbsolute(f) ? posix(path.relative(root, path.resolve(f))) : f.replace(/\\/g, "/"));
    }
  } else {
    for (const raw of inside) {
      const abs = path.resolve(root, raw);
      const rel = path.relative(root, abs);
      if (rel === "") {
        add(root, path.basename(abs));
        continue;
      }
      // The file belongs to the nearest folder above it that is a project — not to its
      // first path segment: src/main.ts in a root package.json project is the root's.
      const scopeDir = nearestProjectDir(path.dirname(abs), root);
      add(scopeDir, posix(path.relative(scopeDir, abs)));
    }
  }

  return Array.from(buckets.entries()).map(([scopeCwd, relFiles]) => {
    const relLabel = path.relative(root, scopeCwd);
    const label = !relLabel ? "" : relLabel.startsWith("..") || path.isAbsolute(relLabel) ? `${posix(scopeCwd)}/` : `${posix(relLabel)}/`;
    return { cwd: scopeCwd, relFiles, label };
  });
}

/** The project a file outside pi's folder belongs to: the nearest folder above it with a project marker or .git. */
function ownProjectDir(dir: string): string {
  const home = path.resolve(os.homedir());
  for (let d = dir; ; d = path.dirname(d)) {
    if (path.dirname(d) === d || path.resolve(d) === home) return dir; // a drive or home is never "the project"
    if (isProjectDir(d) || fileExists(d, ".git")) return d;
  }
}

function readPackageJson(cwd: string): { scripts?: Record<string, string>; eslintConfig?: unknown } | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
  } catch {
    return null;
  }
}

/** `npm init` writes a test script that always fails; running it proves nothing and cannot be fixed by code. */
export function isPlaceholderTestScript(script: string | undefined): boolean {
  if (!script) return false;
  return /no test specified/i.test(script) || /^\s*echo\b[^&|;]*(&&|;)\s*exit\s+1\s*$/i.test(script);
}

/** Why `npm test` should not run here, or null when it should. */
function nodeTestSkipReason(cwd: string): string | null {
  const script = readPackageJson(cwd)?.scripts?.test;
  if (!script) return "no test script in package.json";
  if (isPlaceholderTestScript(script)) return "package.json test script is the npm placeholder — add real tests to enable";
  return null;
}

const ESLINT_CONFIGS = [
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
  "eslint.config.mts",
  "eslint.config.cts",
  ".eslintrc",
  ".eslintrc.js",
  ".eslintrc.cjs",
  ".eslintrc.json",
  ".eslintrc.yaml",
  ".eslintrc.yml",
];

/** ESLint exits with a config error (not a lint error) when the project has no config. */
function hasEslintConfig(cwd: string): boolean {
  if (ESLINT_CONFIGS.some((f) => fileExists(cwd, f))) return true;
  return Boolean(readPackageJson(cwd)?.eslintConfig);
}

const BASE_EXT_TO_LANG: Record<string, string> = {
  ".py": "python",
  ".js": "node",
  ".jsx": "node",
  ".ts": "node",
  ".tsx": "node",
  ".mjs": "node",
  ".cjs": "node",
};

/** True for a file some enabled check covers (by extension) — the files a change is made of. */
export function isCheckedFile(config: VerifyConfig, file: string): boolean {
  return extMapFor(config)[path.extname(file).toLowerCase()] !== undefined;
}

/** Build the extension→language map, layering any user-declared extensions on top. */
function extMapFor(config: VerifyConfig): Record<string, string> {
  const map: Record<string, string> = { ...BASE_EXT_TO_LANG };
  for (const [lang, cfg] of Object.entries(config.languages)) {
    for (const ext of cfg.extensions ?? []) {
      const norm = ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
      map[norm] = lang;
    }
  }
  return map;
}

/** Which languages are implicated by the set of changed files. */
export function languagesForFiles(
  files: string[],
  extMap: Record<string, string> = BASE_EXT_TO_LANG,
): Set<string> {
  const langs = new Set<string>();
  for (const f of files) {
    const lang = extMap[path.extname(f).toLowerCase()];
    if (lang) langs.add(lang);
  }
  return langs;
}

function filesForLang(files: string[], lang: string, extMap: Record<string, string>): string[] {
  return files.filter((f) => extMap[path.extname(f).toLowerCase()] === lang);
}

/** Render a file list for the {files} placeholder; falls back to "." (whole project). */
function filesArg(files: string[]): string {
  return files.length ? files.map((f) => shellQuote(f)).join(" ") : ".";
}

interface PreparedCommand {
  command: string;
  /** Probe to confirm the toolchain exists; if it fails we skip (not fail). */
  probe?: string;
  /** Extra gate: a skip reason when the check does not apply, null when it should run. */
  skipReason?: () => string | null;
}

function rawCommand(cfg: LanguageConfig, kind: CheckKind): string | undefined {
  return kind === "lint" ? cfg.lint : kind === "build" ? cfg.build : cfg.test;
}

async function prepare(
  language: string,
  kind: CheckKind,
  cfg: LanguageConfig,
  cwd: string,
  files: string[],
): Promise<PreparedCommand | null> {
  const raw = rawCommand(cfg, kind);
  if (!raw) return null;

  // A function replacer: a `$` in a file name must not be read as a replacement pattern.
  const withFiles = (command: string) => command.replace(/\{files\}/g, () => filesArg(files));

  if (language === "python") {
    let py = await pythonCmd(cwd);
    if (!py) return { command: raw, probe: "python --version" }; // will skip via probe
    // Ruff reads files, it does not import them: a project interpreter without it (a portable
    // build's python_embeded) borrows PATH Python's.
    if (kind === "lint" && raw.includes("{py} -m ruff") && !(await hasTool(`${py} -m ruff --version`, cwd))) {
      const fallback = await pathPython(cwd);
      if (fallback && (await hasTool(`${fallback} -m ruff --version`, cwd))) py = fallback;
    }
    let command = withFiles(raw.replace(/\{py\}/g, py));
    if (kind === "test" && command.includes("pytest")) {
      const pyFiles = files.filter((f) => f.toLowerCase().endsWith(".py"));
      const hasPyProject =
        fileExists(cwd, "pytest.ini") ||
        fileExists(cwd, "pyproject.toml") ||
        fileExists(cwd, "conftest.py");
      if (pyFiles.length === 0 && !hasPyProject) {
        return {
          command,
          skipReason: () => "no Python tests or pytest config in this project",
        };
      }
      // Scope pytest to this work folder, not parent workspace discovery.
      if (!command.match(/pytest\b[\s\S]*\s+\S/)) {
        command = `${py} -m pytest -q .`;
      }
    }
    // pytest needs the project's interpreter (it imports the code); one without pytest is a
    // missing tool to install, not a failing test.
    const probe = command.includes(`${py} -m ruff`)
      ? `${py} -m ruff --version`
      : command.startsWith("ruff")
        ? "ruff --version"
        : command.includes(`${py} -m pytest`)
          ? `${py} -m pytest --version`
          : `${py} --version`;
    return { command, probe };
  }

  if (language === "node") {
    const probe = cfg[`${kind}Probe`] as string | undefined;
    const usesEslint = /\beslint\b/.test(raw);
    const skipReason =
      kind === "test"
        ? () => nodeTestSkipReason(cwd)
        : kind === "build"
          ? () => (fileExists(cwd, "tsconfig.json") ? null : "no tsconfig.json")
          : () =>
              !fileExists(cwd, "package.json")
                ? "no package.json"
                : usesEslint && !hasEslintConfig(cwd)
                  ? "no ESLint config in this project"
                  : null;
    return { command: withFiles(raw), probe, skipReason };
  }

  if (language === "csharp") {
    // dotnet build/test need a project or solution in the folder they run in.
    const hasProject = () => {
      try {
        return fs.readdirSync(cwd).some((f) => /\.(csproj|sln|slnx)$/i.test(f));
      } catch {
        return false;
      }
    };
    const skipReason = () => (hasProject() ? null : "no .csproj or .sln in this project");
    return { command: withFiles(raw), probe: cfg[`${kind}Probe`] as string | undefined, skipReason };
  }

  // Generic / user-defined language from config.
  return { command: withFiles(raw), probe: cfg[`${kind}Probe`] as string | undefined };
}

async function runCheck(
  language: string,
  kind: CheckKind,
  cfg: LanguageConfig,
  cwd: string,
  timeoutMs: number,
  files: string[],
  signal?: AbortSignal,
  rerunFlakes = false,
  before?: BeforeWorld | null,
): Promise<CheckResult | null> {
  // A file the change deleted is part of the change (its tests still run), but it cannot be
  // handed to a command that takes file names.
  const takesFiles = rawCommand(cfg, kind)?.includes("{files}") ?? false;
  const present = takesFiles ? files.filter((f) => fs.existsSync(path.resolve(cwd, f))) : files;
  if (takesFiles && files.length > 0 && present.length === 0) {
    return { language, kind, label: `${language} ${kind}`, status: "skip", output: "", reason: "not applicable: the changed files were deleted" };
  }
  const prepared = await prepare(language, kind, cfg, cwd, present);
  if (!prepared) return null;

  const label = `${language} ${kind}`;

  const notApplicable = prepared.skipReason?.();
  if (notApplicable) {
    return { language, kind, label, status: "skip", output: "", reason: `not applicable: ${notApplicable}` };
  }

  if (prepared.probe && !(await hasTool(prepared.probe, cwd))) {
    return {
      language,
      kind,
      label,
      status: "skip",
      output: "",
      reason: `toolchain missing (probe failed: \`${prepared.probe}\`) — run /doctor`,
    };
  }

  const r = await run(prepared.command, cwd, timeoutMs, signal);
  if (r.aborted) return null; // cancelled — omit rather than report a fake result
  if (r.timedOut) {
    return {
      language,
      kind,
      label,
      status: "fail",
      output: `Command timed out after ${timeoutMs}ms: \`${prepared.command}\`\n${r.out}`,
    };
  }
  // pytest exits 5 when it collected zero tests. "No tests" is not a failure —
  // treat it as a skip so the gate doesn't fire on a project that simply has
  // none yet.
  if (kind === "test" && prepared.command.includes("pytest") && r.code === 5) {
    return { language, kind, label, status: "skip", output: "", reason: "no tests collected" };
  }
  let output = r.out;
  if (kind === "test" && r.code !== 0 && rerunFlakes) {
    const note = await loadDependent(r.out, cwd, timeoutMs, signal);
    if (note) output = `${note}\n\n${r.out}`;
  }
  // A failure says what ran where: a wrong folder or path is then visible, not guessed at.
  if (r.code !== 0) output = `$ ${prepared.command}   (in ${cwd})\n${output}`;

  if (r.code !== 0 && before?.trusted) {
    const split = await splitByCause(r.out, language, kind, cfg, cwd, timeoutMs, files, before, signal);
    if (signal?.aborted) return null;
    if (split && split.old.length > 0) {
      const old = split.old.map(describeFailure);
      if (split.fresh.length === 0) {
        return { language, kind, label, status: "pass", output, reason: `${old.length} already failing before this change — not blocking`, preexisting: old };
      }
      output =
        `CAUSED BY THIS CHANGE — fix these:\n${split.fresh.map((s) => `  ${describeFailure(s)}`).join("\n")}\n` +
        `ALREADY FAILING BEFORE THIS CHANGE — not yours, leave them alone:\n${old.map((s) => `  ${s}`).join("\n")}\n\n${output}`;
      return { language, kind, label, status: "fail", output, preexisting: old };
    }
  }
  return {
    language,
    kind,
    label,
    status: r.code === 0 ? "pass" : "fail",
    output,
  };
}

/**
 * Run the check again with the change taken out, and sort its failures: `fresh` ones appear
 * only with the change, `old` ones either way. Null when the outputs cannot be compared.
 */
async function splitByCause(
  out: string,
  language: string,
  kind: CheckKind,
  cfg: LanguageConfig,
  cwd: string,
  timeoutMs: number,
  files: string[],
  before: BeforeWorld,
  signal?: AbortSignal,
): Promise<{ fresh: string[]; old: string[] } | null> {
  const after = parseFailures(out);
  if (!after) return null;
  // A command given the changed files (lint) gets, before the change, only those that existed.
  const takesFiles = rawCommand(cfg, kind)?.includes("{files}") ?? false;
  const existed = takesFiles ? files.filter((f) => before.existedBefore(path.resolve(cwd, f))) : files;
  let failedBefore: Set<string> | null;
  if (takesFiles && files.length > 0 && existed.length === 0) {
    failedBefore = new Set(); // every file is new: nothing failed before
  } else {
    const prepared = await prepare(language, kind, cfg, cwd, existed);
    if (!prepared) return null;
    const key = `${cwd}\n${prepared.command}`;
    if (before.cache.has(key)) {
      failedBefore = before.cache.get(key)!;
    } else {
      const r = await before.run(() => run(prepared.command, cwd, timeoutMs, signal));
      if (r.aborted) return null;
      failedBefore = r.timedOut ? null : r.code === 0 ? new Set() : parseFailures(r.out);
      before.cache.set(key, failedBefore);
    }
  }
  if (!failedBefore) return null;
  const fresh = [...after].filter((s) => !failedBefore!.has(s));
  const old = [...after].filter((s) => failedBefore!.has(s));
  return { fresh, old };
}

/**
 * Verify the project. `changedFiles` narrows which languages to check; pass an
 * empty array to check every enabled language (used by the explicit /verify).
 */
export async function verify(
  cwd: string,
  changedFiles: string[],
  config: VerifyConfig,
  only: CheckKind[] = ["lint", "build", "test"],
  signal?: AbortSignal,
  /** Called before each check runs, e.g. "python test" (with subproject prefix when isolated). */
  onCheck?: (label: string) => void,
  /** The project before the change: failures that were already there do not fail the check. */
  before?: BeforeWorld | null,
): Promise<VerifyResult> {
  if (changedFiles.length === 0 && config.isolateSubprojects && isMultiProjectWorkspace(cwd)) {
    return {
      ran: false,
      failed: false,
      checks: [
        {
          language: "workspace",
          kind: "test",
          label: "workspace scope",
          status: "skip",
          output: "",
          reason:
            "pi cwd is a multi-project folder — use verify with changed files only, or run pi inside one project (e.g. my-game)",
        },
      ],
    };
  }

  const scopes = partitionScopes(cwd, changedFiles, config.isolateSubprojects);
  const enabled = Object.entries(config.languages).filter(([, c]) => c.enabled !== false);
  const extMap = extMapFor(config);

  const checks: CheckResult[] = [];

  for (const scope of scopes) {
    const scopeFiles = scope.relFiles;
    let targetLangs: string[];
    if (scopeFiles.length === 0) {
      targetLangs = enabled.map(([id]) => id);
    } else {
      const implicated = languagesForFiles(scopeFiles, extMap);
      targetLangs = enabled.map(([id]) => id).filter((id) => implicated.has(id));
    }

    for (const lang of targetLangs) {
      const cfg = config.languages[lang];
      const langFiles = scopeFiles.length ? filesForLang(scopeFiles, lang, extMap) : [];
      for (const kind of only) {
        onCheck?.(`${scope.label ? `${scope.label} ` : ""}${lang} ${kind}`);
        const result = await runCheck(lang, kind, cfg, scope.cwd, config.timeoutMs, langFiles, signal, config.rerunFlakes !== false, before);
        if (!result) continue;
        if (scope.label) {
          result.label = `${scope.label} ${result.label}`;
        }
        checks.push(result);
      }
    }
  }

  const ran = checks.some((c) => c.status !== "skip");
  const failed = checks.some((c) => c.status === "fail");
  return { ran, failed, checks };
}

export interface ToolStatus {
  name: string;
  ok: boolean;
  hint: string;
}

/**
 * Check that the toolchain needed by the *enabled* languages is present.
 * Used by /doctor and the session_start warning so a missing tool is never a
 * silent skip.
 */
export async function toolchainStatus(cwd: string, config: VerifyConfig): Promise<ToolStatus[]> {
  const out: ToolStatus[] = [];
  const enabled = Object.entries(config.languages).filter(([, c]) => c.enabled !== false);

  for (const [lang, cfg] of enabled) {
    if (lang === "python") {
      const py = await pythonCmd(cwd);
      out.push({ name: "python", ok: py !== null, hint: "Install Python 3 and put it on PATH" });
      if (!py) continue;
      out.push({
        name: "ruff",
        ok: (await hasTool(`${py} -m ruff --version`, cwd)) || (await hasTool("ruff --version", cwd)),
        hint: `${py} -m pip install ruff`,
      });
      out.push({
        name: "pytest",
        ok: await hasTool(`${py} -m pytest --version`, cwd),
        hint: `${py} -m pip install pytest`,
      });
      continue;
    }

    if (lang === "node") {
      out.push({ name: "node", ok: await hasTool("node --version", cwd), hint: "Install Node.js" });
      out.push({ name: "npm", ok: await hasTool("npm --version", cwd), hint: "Install Node.js (includes npm)" });
      // Only flag the typechecker when the project actually uses TypeScript.
      if (fileExists(cwd, "tsconfig.json")) {
        out.push({
          name: "tsc",
          ok: await hasTool("npx --no-install tsc --version", cwd),
          hint: "npm install -D typescript",
        });
      }
      continue;
    }

    // Generic languages: check whatever probes they declared.
    for (const kind of ["lint", "test"] as const) {
      const probe = cfg[`${kind}Probe`] as string | undefined;
      if (probe) {
        out.push({ name: `${lang} ${kind}`, ok: await hasTool(probe, cwd), hint: `ensure \`${probe}\` works` });
      }
    }
  }
  return out;
}

/**
 * Every check skipped and at least one because a tool is missing — nothing was
 * verified and the user must install something. "Not applicable" skips alone are fine.
 */
export function allSkippedForMissingTools(result: VerifyResult): boolean {
  return (
    result.checks.length > 0 &&
    result.checks.every((c) => c.status === "skip") &&
    result.checks.some((c) => c.reason?.startsWith("toolchain missing"))
  );
}

/** Render check results into a compact, model-readable report. */
export function formatReport(result: VerifyResult): string {
  if (result.checks.length === 0) return "No applicable checks for the changed files.";
  const lines: string[] = [];
  if (allSkippedForMissingTools(result)) {
    lines.push("WARNING: All checks were SKIPPED — this is NOT a pass. Install missing tools (/doctor) and run verify again.");
    lines.push("");
  }
  for (const c of result.checks) {
    const icon = c.status === "pass" ? "PASS" : c.status === "fail" ? "FAIL" : "SKIP";
    const suffix = c.reason ? ` (${c.reason})` : "";
    lines.push(`[${icon}] ${c.label}${suffix}`);
    if (c.status === "fail" && c.output) {
      lines.push(clipMiddle(c.output, 4000));
    }
  }
  return lines.join("\n");
}
