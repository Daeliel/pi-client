import * as fs from "node:fs";
import * as path from "node:path";
import { hasTool } from "../verify/engine";
import { clipMiddle } from "../shared/output";
import type { ReleaseConfig, ReleaseTargetConfig } from "./config";
import { runCommand } from "../shared/run-command";
import {
  androidReleaseReady,
  formatDoctorReport,
  parseFlutterDoctorOutput,
  type DoctorCheck,
  type DoctorResult,
} from "./flutter-doctor";


export interface BuildResult {
  ok: boolean;
  target: string;
  command: string;
  artifactPath: string;
  artifactExists: boolean;
  artifactSizeBytes?: number;
  output: string;
  reason?: string;
}

async function run(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<{
  code: number;
  out: string;
  timedOut: boolean;
  aborted: boolean;
}> {
  const r = await runCommand(command, { cwd, timeoutMs, signal, maxOutputBytes: 32 * 1024 * 1024 });
  return { code: r.code, out: r.out, timedOut: r.timedOut, aborted: r.aborted };
}

function fileExists(cwd: string, rel: string): boolean {
  try {
    return fs.existsSync(path.join(cwd, rel));
  } catch {
    return false;
  }
}

/** True when cwd looks like a Flutter app with an Android subproject. */
export function isFlutterAndroidProject(cwd: string): boolean {
  return fileExists(cwd, "pubspec.yaml") && fileExists(cwd, "android");
}

function quoteIfNeeded(cmd: string): string {
  if (cmd.includes(" ") && !cmd.startsWith('"')) return `"${cmd}"`;
  return cmd;
}

/** Resolve flutter executable for this client. */
export async function resolveFlutterCommand(cwd: string, config: ReleaseConfig): Promise<string | null> {
  if (config.flutterCommand?.trim()) {
    const c = config.flutterCommand.trim();
    const probe = c.toLowerCase().endsWith(".bat") ? `"${c}" --version` : `${quoteIfNeeded(c)} --version`;
    if (await hasTool(probe, cwd)) return c.toLowerCase().endsWith(".bat") ? `"${c}"` : quoteIfNeeded(c);
  }

  if (await hasTool("flutter --version", cwd)) return "flutter";

  const root = process.env.FLUTTER_ROOT?.trim();
  if (root) {
    const winBat = path.join(root, "bin", "flutter.bat");
    if (fs.existsSync(winBat)) return `"${winBat}"`;
    const unix = path.join(root, "bin", "flutter");
    if (fs.existsSync(unix)) return `"${unix}"`;
  }

  return null;
}

function projectChecks(cwd: string): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  checks.push({
    id: "pubspec",
    name: "Flutter project",
    ok: fileExists(cwd, "pubspec.yaml"),
    warn: false,
    detail: fileExists(cwd, "pubspec.yaml") ? "pubspec.yaml found" : "pubspec.yaml missing",
    hint: "Run release tools from the Flutter app root (where pubspec.yaml lives)",
  });
  checks.push({
    id: "android_dir",
    name: "Android project",
    ok: fileExists(cwd, "android"),
    warn: false,
    detail: fileExists(cwd, "android") ? "android/ directory found" : "android/ directory missing",
    hint: "Run `flutter create .` in the project or add Android platform support",
  });
  return checks;
}

export async function runReleaseDoctor(cwd: string, config: ReleaseConfig): Promise<DoctorResult> {
  const project = projectChecks(cwd);
  const projectOk = project.every((c) => c.ok);

  const flutter = await resolveFlutterCommand(cwd, config);
  if (!flutter) {
    return {
      ready: false,
      checks: [
        ...project,
        {
          id: "flutter_cmd",
          name: "Flutter command",
          ok: false,
          warn: false,
          detail: "flutter not found on PATH",
          hint:
            "Set FLUTTER_ROOT, add flutter/bin to PATH, or set flutterCommand in .pi/release.config.json",
        },
      ],
      rawOutput: "",
    };
  }

  const r = await run(`${flutter} doctor -v`, cwd, 120000);
  const parsed = parseFlutterDoctorOutput(r.out);
  const checks = [...project, ...parsed];
  return { ready: projectOk && androidReleaseReady(parsed), checks, rawOutput: r.out };
}

export function formatDoctorMessage(result: DoctorResult, cwd: string): string {
  const project = result.checks.filter((c) => c.id === "pubspec" || c.id === "android_dir");
  const rest = result.checks.filter((c) => c.id !== "pubspec" && c.id !== "android_dir");
  const body = formatDoctorReport({ ...result, checks: rest }, project);
  if (!isFlutterAndroidProject(cwd)) {
    return `${body}\n\nNote: ${path.basename(cwd)} does not look like a Flutter Android project.`;
  }
  return body;
}

function substituteFlutter(command: string, flutter: string): string {
  if (command.startsWith("flutter ")) return `${flutter} ${command.slice("flutter ".length)}`;
  if (command === "flutter") return flutter;
  return command;
}

export async function runReleaseBuild(
  cwd: string,
  config: ReleaseConfig,
  targetKey: string,
  signal?: AbortSignal,
): Promise<BuildResult> {
  const target = config.targets[targetKey];
  if (!target) {
    return {
      ok: false,
      target: targetKey,
      command: "",
      artifactPath: "",
      artifactExists: false,
      output: "",
      reason: `Unknown target "${targetKey}". Known: ${Object.keys(config.targets).join(", ")}`,
    };
  }

  const doctor = await runReleaseDoctor(cwd, config);
  if (!doctor.ready) {
    return {
      ok: false,
      target: targetKey,
      command: target.command,
      artifactPath: target.artifactPath,
      artifactExists: false,
      output: formatDoctorMessage(doctor, cwd),
      reason: "release_doctor not ready — fix toolchain before building",
    };
  }

  const flutter = await resolveFlutterCommand(cwd, config);
  if (!flutter) {
    return {
      ok: false,
      target: targetKey,
      command: target.command,
      artifactPath: target.artifactPath,
      artifactExists: false,
      output: "",
      reason: "flutter command not found",
    };
  }

  const command = substituteFlutter(target.command, flutter);
  const started = Date.now();
  const r = await run(command, cwd, config.timeoutMs, signal);

  const artifactAbs = path.join(cwd, target.artifactPath);
  const artifactExists = fs.existsSync(artifactAbs);
  let artifactSizeBytes: number | undefined;
  // An artifact left by an earlier build proves nothing about this one.
  let artifactFresh = false;
  if (artifactExists) {
    try {
      const st = fs.statSync(artifactAbs);
      artifactSizeBytes = st.size;
      artifactFresh = st.mtimeMs >= started - 2000;
    } catch {
      /* ignore */
    }
  }

  // A cancelled build comes back with exit code 0 and no output: it built nothing.
  const ok = !r.aborted && r.code === 0 && artifactExists && artifactFresh && !r.timedOut;
  let reason: string | undefined;
  if (r.aborted) reason = "build cancelled before it finished — nothing was built";
  else if (r.timedOut) reason = `build timed out after ${config.timeoutMs}ms`;
  else if (r.code !== 0) reason = `build exited ${r.code}`;
  else if (!artifactExists) reason = `build exited 0 but artifact missing: ${target.artifactPath}`;
  else if (!artifactFresh) reason = `build exited 0 but ${target.artifactPath} was not written by this build (it is older)`;

  return {
    ok,
    target: targetKey,
    command,
    artifactPath: target.artifactPath,
    artifactExists,
    artifactSizeBytes,
    output: r.out,
    reason,
  };
}

export function formatBuildReport(result: BuildResult, targetCfg?: ReleaseTargetConfig): string {
  const label = targetCfg?.label ?? result.target;
  const lines: string[] = [];
  lines.push(result.ok ? `RELEASE BUILD OK: ${label}` : `RELEASE BUILD FAILED: ${label}`);
  lines.push(`Command: ${result.command}`);
  if (result.reason) lines.push(`Reason: ${result.reason}`);
  if (result.artifactExists) {
    const mb = result.artifactSizeBytes != null ? (result.artifactSizeBytes / (1024 * 1024)).toFixed(2) : "?";
    lines.push(`Artifact: ${result.artifactPath} (${mb} MB)`);
  } else {
    lines.push(`Expected artifact: ${result.artifactPath}`);
  }
  if (result.output) {
    const cause = gradleFailureBlock(result.output);
    if (cause && !result.ok) lines.push("", "What went wrong (from the Gradle log):", cause);
    lines.push("", clipMiddle(result.output, 6000, 0.25));
  }
  return lines.join("\n");
}

/**
 * Gradle's "* What went wrong:" section, which sits at the END of a long build log —
 * the part a head-only cut threw away.
 */
export function gradleFailureBlock(output: string): string | null {
  const start = output.search(/\* What went wrong:/);
  if (start < 0) return null;
  const rest = output.slice(start);
  const end = rest.search(/\n\* (Try|Get more help|Exception is):/);
  return clipMiddle(end > 0 ? rest.slice(0, end) : rest, 2000);
}

export function listTargetKeys(config: ReleaseConfig): string[] {
  return Object.keys(config.targets).sort();
}
