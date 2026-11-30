import * as os from "node:os";
import * as path from "node:path";
import { normalizeToolPath } from "../shared/edit-tools";

/**
 * What the guard asks about before a tool runs. Plain functions over the tool input, so
 * every rule can be tested without a model.
 *
 * The aim is the few things that cannot be undone or that leak secrets, not a sandbox:
 * deleting outside the project, admin rights, running a download, wiping a disk, reading
 * keys. Ordinary project work (`rm -rf node_modules`, `rm -rf dist`, installs, builds)
 * never matches.
 */

export type Kind = "command" | "secret" | "outside" | "web";

export interface Finding {
  kind: Kind;
  /** What it would do, for the user and the model: "delete a folder outside the project". */
  what: string;
  /** What "allow for this session" remembers. */
  key: string;
}

export interface Where {
  cwd: string;
  home?: string;
  tmp?: string;
}

const strip = (s: string) => s.replace(/^["'`]+|["'`;,)]+$/g, "");

function homeOf(where: Where): string {
  return where.home ?? os.homedir();
}

/** Expand ~ and the home variables; null when the path starts with a variable we cannot know. */
function expand(token: string, where: Where): string | null {
  const home = homeOf(where);
  let t = token;
  t = t.replace(/^~(?=$|[\\/])/, home);
  t = t.replace(/^(\$HOME|\$\{HOME\}|\$env:USERPROFILE|\$env:HOME|%USERPROFILE%|%HOMEPATH%)(?=$|[\\/])/i, home);
  if (/^[$%]/.test(t)) return null;
  return normalizeToolPath(t);
}

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Command parts in order: `a && b; c | d` → a, b, c, d. Quotes are not parsed; good enough here. */
function segments(command: string): string[] {
  return command
    .split(/\r?\n|&&|\|\||;|\|/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function words(segment: string): string[] {
  return (segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(strip).filter(Boolean);
}

const CD = /^(cd|chdir|pushd|Set-Location|sl)$/i;
const RM = /^(rm|Remove-Item|ri|rd|rmdir|del|erase)$/i;

/** A recursive delete whose target is outside the project, the whole project, or unknown. */
function deleteFindings(command: string, where: Where): Finding[] {
  const out: Finding[] = [];
  let base = path.resolve(where.cwd);
  const tmp = path.resolve(where.tmp ?? os.tmpdir());
  for (const seg of segments(command)) {
    let w = words(seg);
    if (w[0] && /^(sudo|doas)$/i.test(w[0])) w = w.slice(1);
    const [cmd, ...args] = w;
    if (!cmd) continue;
    if (CD.test(cmd) && args[0]) {
      const to = expand(args[0], where);
      if (to) base = path.resolve(base, to);
      continue;
    }
    if (!RM.test(cmd)) continue;
    const lower = cmd.toLowerCase();
    const recursive =
      lower === "rm"
        ? args.some((a) => /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(a) || a === "--recursive")
        : lower === "remove-item" || lower === "ri"
          ? args.some((a) => /^-r(e(c(u(r(s(e)?)?)?)?)?)?$/i.test(a))
          : args.some((a) => /^\/s$/i.test(a));
    if (!recursive) continue;
    const targets = args.filter((a) => !a.startsWith("-") && !/^\/[a-z]$/i.test(a) && !/^-?(Path|LiteralPath)$/i.test(a));
    for (const t of targets) {
      const expanded = expand(t, where);
      if (expanded === null) {
        out.push({ kind: "command", what: `delete a folder named by a variable (${t})`, key: `rm:${t}` });
        continue;
      }
      // `C:\…` is a full path on Windows; elsewhere path.resolve would read it as a folder in the project.
      if (process.platform !== "win32" && /^[A-Za-z]:([\\/]|$)/.test(expanded)) {
        out.push({ kind: "command", what: `delete ${t} (outside the project)`, key: `rm:${t}` });
        continue;
      }
      const target = path.resolve(base, expanded.replace(/[\\/]\*$/, "") || ".");
      if (inside(target, tmp) && target !== tmp) continue;
      if (target === path.resolve(where.cwd) || /^\.?[\\/]?\*$/.test(t)) {
        out.push({ kind: "command", what: "delete the whole project", key: `rm:${target}` });
      } else if (!inside(target, path.resolve(where.cwd))) {
        out.push({ kind: "command", what: `delete ${target} (outside the project)`, key: `rm:${target}` });
      }
    }
  }
  return out;
}

const COMMAND_RULES: { re: RegExp; what: string }[] = [
  { re: /(^|[\s;&|(])(sudo|doas|pkexec)\s/, what: "run a command as administrator (sudo)" },
  { re: /(^|[\s;&|(])su\s+(-|root\b|-c\b)/, what: "switch to another user (su)" },
  { re: /\brunas(\.exe)?\s|-Verb\s+RunAs\b/i, what: "run a command as administrator" },
  {
    re: /\b(curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^|;&\n]*\|\s*(sudo\s+)?((ba|z|da|k)?sh|python3?|node|perl|ruby|iex|Invoke-Expression|powershell|pwsh)\b/i,
    what: "run a script straight from the internet",
  },
  { re: /\b(iex|Invoke-Expression)\b[^;\n]*\b(iwr|irm|Invoke-WebRequest|Invoke-RestMethod|DownloadString|curl|wget)\b/i, what: "run a script straight from the internet" },
  { re: /\b(ba)?sh\s+(<\(\s*|-c\s+["']?\$\(\s*)(curl|wget)\b/, what: "run a script straight from the internet" },
  { re: /\bmkfs(\.\w+)?\b|\bdd\b[^;|&\n]*\bof=\/dev\/|>\s*\/dev\/(sd|nvme|hd|disk|mmcblk)/, what: "write over a disk" },
  { re: /\bformat(\.com)?\s+[a-z]:|\bdiskpart\b|\b(Format-Volume|Clear-Disk|Initialize-Disk|Remove-Partition)\b/i, what: "format or wipe a disk" },
  { re: /(^|[;&|]\s*)(sudo\s+)?(shutdown|reboot|poweroff|halt|Stop-Computer|Restart-Computer)(?![-.\w])/i, what: "shut down or restart this computer" },
  { re: /\bch(mod|own)\s+(-\w*R\w*|--recursive)\b[^;&|\n]*\s(\/|~|\/\*|[A-Za-z]:[\\/]?)(\s|$)/, what: "change permissions on the whole disk or home folder" },
  { re: /\bchmod\s+(-\w*R\w*\s+|--recursive\s+)777\b/, what: "make files writable by everyone (chmod -R 777)" },
  { re: /\breg(\.exe)?\s+delete\s+HK(LM|EY_LOCAL_MACHINE|CR|U)\b|Remove-Item\b[^;\n]*\bHK(LM|CU|CR):/i, what: "delete Windows registry keys" },
  { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, what: "run a fork bomb" },
];

/** Shell commands that cannot be undone or that hand over the machine. */
export function dangerousCommand(command: string, where: Where): Finding[] {
  const out = deleteFindings(command, where);
  for (const rule of COMMAND_RULES) {
    if (rule.re.test(command)) out.push({ kind: "command", what: rule.what, key: `cmd:${command.trim()}` });
  }
  return out;
}

/** Files that hold keys, passwords or tokens. `.env.example` and public keys are not secret. */
const SECRET_NAME =
  /(^|[\\/])(\.env(\.(?!(example|sample|template|defaults?|dist)\b)[\w.-]+)?|id_(rsa|dsa|ecdsa|ed25519)|\.netrc|_netrc|\.pgpass|\.pypirc|\.git-credentials|credentials(\.json)?|auth\.json)$/i;
const SECRET_DIR = /(^|[\\/])\.(ssh|aws|gnupg|kube|docker|azure|gcloud)([\\/]|$)|(^|[\\/])gcloud[\\/]/i;
const SECRET_EXT = /\.(pem|p12|pfx|key|keystore|jks)$/i;

export function isSecretPath(p: string): boolean {
  const n = strip(p);
  return SECRET_NAME.test(n) || SECRET_DIR.test(n) || SECRET_EXT.test(n);
}

const ENV_DUMP = /^(env|printenv|set|export\s+-p)$|^(Get-ChildItem|gci|ls|dir)\s+env:\\?$/i;
const LISTING = /^(ls|dir|stat|file|test|\[|Test-Path|Get-Item|gi|Get-ChildItem|gci)\b(?!\s+env:)/i;
const SECRET_VAR = /\$\{?\w*(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)\w*\}?|\$env:\w*(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)\w*|%\w*(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)\w*%/i;

/** A shell command that reads or prints secrets: a key file, a token variable, all environment variables. */
export function secretCommand(command: string): Finding[] {
  const out: Finding[] = [];
  for (const seg of segments(command)) {
    if (ENV_DUMP.test(seg.trim())) out.push({ kind: "secret", what: "print all environment variables (they can hold keys)", key: "env-dump" });
    // Listing a file or testing that it exists does not read it.
    if (LISTING.test(seg.trim()) && !/-(Raw|Encoding)\b/i.test(seg)) continue;
    for (const w of words(seg)) {
      // `< .env`, `@.env`, `file=@.env`, `--env-file=.env`: the file name is after the last = or @.
      const file = w.replace(/^[<>]+/, "").replace(/^.*[=@]/, "");
      if (file && !/^-/.test(file) && isSecretPath(file)) out.push({ kind: "secret", what: `use a file that can hold keys (${file})`, key: `secret:${file}` });
    }
  }
  const v = command.match(SECRET_VAR);
  if (v) out.push({ kind: "secret", what: `use a variable that can hold a key (${v[0]})`, key: `secret-var:${v[0]}` });
  return out;
}

/** Reading a key file with a file tool. */
export function secretRead(filePath: string): Finding[] {
  return isSecretPath(filePath) ? [{ kind: "secret", what: `read a file that can hold keys (${filePath})`, key: `secret:${filePath}` }] : [];
}

/** Writing a file outside the project (temp files are fine); writing a key file anywhere. */
export function editFindings(filePath: string, where: Where): Finding[] {
  const out: Finding[] = [];
  const abs = path.resolve(where.cwd, filePath);
  const tmp = path.resolve(where.tmp ?? os.tmpdir());
  if (!inside(abs, path.resolve(where.cwd)) && !inside(abs, tmp)) {
    out.push({ kind: "outside", what: `change a file outside the project (${abs})`, key: `outside:${abs}` });
  }
  if (isSecretPath(filePath)) out.push({ kind: "secret", what: `change a file that can hold keys (${filePath})`, key: `secret:${filePath}` });
  return out;
}

const NETWORK =
  /(^|[\s;&|(])(curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|nc|ncat|netcat|scp|sftp|ftp|ssh|telnet)(\.exe)?\s|\bcertutil\b[^;\n]*-urlcache|\bbitsadmin\b|Net\.WebClient|\brsync\b[^;\n]*\S+:/i;

/** After web text was read: a command that sends or fetches data over the network. */
export function networkCommand(command: string): Finding[] {
  return NETWORK.test(command) ? [{ kind: "web", what: "contact the network after reading web pages", key: `net:${command.trim()}` }] : [];
}
