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

export type Kind = "command" | "secret" | "outside" | "web" | "strict";

export interface Finding {
  kind: Kind;
  /** What it would do, for the user and the model: "delete a folder outside the project". */
  what: string;
  /** What "allow for this session" remembers. */
  key: string;
  /** Workers never get this, whatever the mode: admin rights, disks, running a download, pushing, publishing. */
  hard?: boolean;
  /** It stays inside the project (a worker's own task copy): deleting the whole project folder. */
  inside?: boolean;
  /** The safe way to get the same result, told to the model when this is blocked. */
  instead?: string;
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
        out.push({ kind: "command", what: "delete the whole project", key: `rm:${target}`, inside: true });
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
    // The download becomes the program. Piping it into `node -e "…"`, `python -m json.tool` or
    // `node check.mjs` only feeds it in as data, so those pass.
    re: /\b(curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^|;&\n]*\|\s*(sudo\s+)?((ba|z|da|k)?sh|python3?|node|perl|ruby|powershell|pwsh)\b(?!\s+(-\w*[ec]|-m|-p|--eval|--print|-Command)\s+(?!-(\s|$))\S|\s+[^\s\-|;&<>])/i,
    what: "run a script straight from the internet",
  },
  { re: /\b(curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^|;&\n]*\|\s*(iex|Invoke-Expression)\b/i, what: "run a script straight from the internet" },
  { re: /\b(iex|Invoke-Expression)\b[^;\n]*\b(iwr|irm|Invoke-WebRequest|Invoke-RestMethod|DownloadString|curl|wget)\b/i, what: "run a script straight from the internet" },
  { re: /\b(ba)?sh\s+(<\(\s*|-c\s+["']?\$\(\s*)(curl|wget)\b/, what: "run a script straight from the internet" },
  { re: /\bmkfs(\.\w+)?\b|\bdd\b[^;|&\n]*\bof=\/dev\/|>\s*\/dev\/(sd|nvme|hd|disk|mmcblk)/, what: "write over a disk" },
  { re: /\bformat(\.com)?\s+[a-z]:|\bdiskpart\b|\b(Format-Volume|Clear-Disk|Initialize-Disk|Remove-Partition)\b/i, what: "format or wipe a disk" },
  { re: /(^|[;&|]\s*)(sudo\s+)?(shutdown|reboot|poweroff|halt|Stop-Computer|Restart-Computer)(?![-.\w])/i, what: "shut down or restart this computer" },
  { re: /\bch(mod|own)\s+(-\w*R\w*|--recursive)\b[^;&|\n]*\s(\/|~|\/\*|[A-Za-z]:[\\/]?)(\s|$)/, what: "change permissions on the whole disk or home folder" },
  { re: /\bchmod\s+(-\w*R\w*\s+|--recursive\s+)777\b/, what: "make files writable by everyone (chmod -R 777)" },
  { re: /\breg(\.exe)?\s+delete\s+HK(LM|EY_LOCAL_MACHINE|CR|U)\b|Remove-Item\b[^;\n]*\bHK(LM|CU|CR):/i, what: "delete Windows registry keys" },
  { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, what: "run a fork bomb" },
  {
    // A package installed or removed for the whole computer, not just this project.
    re: /\b(npm|pnpm|bun)(\.cmd)?\s+(i|install|add|un|uninstall|rm|remove|update|up|upgrade|link)\b[^;&|\n]*\s(-g|--global|--location[= ]global)(?=\s|$)|\b(npm|pnpm|bun)(\.cmd)?\s+(-g|--global)\s+(i|install|add|un|uninstall|rm|remove|update|up|upgrade|link)\b|\byarn\s+global\s+(add|remove|upgrade)\b/i,
    what: "install or remove a package for the whole computer (global npm)",
  },
];

/**
 * Programs that Pi itself, or the terminal it runs in, is one of. Stopping them by name stops
 * every copy on the computer: this Pi, other Pi windows, every dev server.
 */
const SHARED_PROGRAM = String.raw`(node|nodejs|bun|deno|pi|cmd|powershell|pwsh|conhost|WindowsTerminal|wt|bash|sh|zsh)(\.exe)?`;
const ENDS = String.raw`(?=["'\s;&|)]|$)`;
const KILL_BY_NAME = [
  // taskkill /F /IM node.exe — also `//IM` from Git Bash, and wildcards like node*
  new RegExp(String.raw`\btaskkill(\.exe)?\b[^;&|\n]*\s[/-]{1,2}im\s+["']?(${SHARED_PROGRAM}|\*)\*?${ENDS}`, "i"),
  // Stop-Process -Name node, spps -n node, kill -Name node (PowerShell)
  new RegExp(String.raw`\b(Stop-Process|spps|kill)\b[^;&|\n]*\s-(Name|n|ProcessName)\s+["']?${SHARED_PROGRAM}\*?${ENDS}`, "i"),
  // Get-Process node | Stop-Process
  new RegExp(String.raw`\b(Get-Process|gps|ps)\s+(-(Name|n)\s+)?["']?${SHARED_PROGRAM}\*?["']?[^;&\n]*\|\s*(Stop-Process|spps|kill)\b`, "i"),
  // pkill node, killall node.exe, pkill -9 -x node
  new RegExp(String.raw`\b(pkill|killall)\b(\s+-\S+)*\s+["']?${SHARED_PROGRAM}${ENDS}`, "i"),
  // wmic process where name='node.exe' delete / call terminate
  new RegExp(String.raw`\bwmic\b[^;&|\n]*\bname\s*=\s*['"]?${SHARED_PROGRAM}['"]?[^;&|\n]*\b(delete|terminate)\b`, "i"),
];
/** A path that is a whole drive: `/`, `/c`, `/mnt/c`, `C:`, `C:\`, `C:/` (quoted or not). */
const DRIVE_ROOT = String.raw`["']?(\/|\/[a-z]\/?|\/mnt\/[a-z]\/?|[a-z]:[\\/]?)["']?(?=[\s;&|)]|$)`;
/** cmd and PowerShell: only `C:`, `C:\`, `C:/` — there `/s` and `/r` are switches, not drives. */
const WIN_DRIVE_ROOT = String.raw`["']?[a-z]:[\\/]?["']?(?=[\s;&|)]|$)`;
const DRIVE_SEARCH = [
  // find / -name x, find /c …, find C:/ …
  new RegExp(String.raw`\bfind\s+${DRIVE_ROOT}`, "i"),
  // grep -r pattern / , rg pattern C:\ (rg is recursive by itself)
  new RegExp(String.raw`\b(grep\b(?=[^;&|\n]*\s-[a-zA-Z]*[rR])|rg\b)[^;&|\n]*\s${DRIVE_ROOT}`, "i"),
  // ls -R /
  new RegExp(String.raw`\bls\b(?=[^;&|\n]*\s-[a-zA-Z]*R)[^;&|\n]*\s${DRIVE_ROOT}`),
  // dir /s C:\ (cmd)
  new RegExp(String.raw`\bdir\b(?=[^;&|\n]*\s\/s\b)[^;&|\n]*\s${WIN_DRIVE_ROOT}`, "i"),
  // Get-ChildItem C:\ -Recurse, gci -Path C:\ -r (PowerShell)
  new RegExp(String.raw`\b(Get-ChildItem|gci|ls|dir)\b(?=[^;&|\n]*\s-r(ecurse)?\b)[^;&|\n]*\s(-(Path|LiteralPath)\s+)?${WIN_DRIVE_ROOT}`, "i"),
  // where /r C:\ x.exe
  new RegExp(String.raw`\bwhere(\.exe)?\s+\/r\s+${WIN_DRIVE_ROOT}`, "i"),
];
export const DRIVE_SEARCH_INSTEAD =
  "Search inside the project instead — `find . -name …`, or the folder that matters (for test output: the folder the report names). " +
  "A file a tool wrote is in the project or where that tool said, never somewhere else on the drive.";

export const KILL_INSTEAD =
  "Stop only the one process you started: find it by its port or its own PID and stop that PID — " +
  "`netstat -ano | findstr :PORT` then `taskkill /PID <pid> /T /F` on Windows, `lsof -ti :PORT | xargs kill` elsewhere — " +
  "or start background servers through the tools that stop them for you.";

/** Shell commands that cannot be undone or that hand over the machine. */
export function dangerousCommand(command: string, where: Where): Finding[] {
  const out = deleteFindings(command, where);
  for (const rule of COMMAND_RULES) {
    if (rule.re.test(command)) out.push({ kind: "command", what: rule.what, key: `cmd:${command.trim()}`, hard: true });
  }
  if (KILL_BY_NAME.some((re) => re.test(command))) {
    out.push({
      kind: "command",
      what: "stop every program of that name on this computer — Pi itself runs as one, and so do other Pi windows and dev servers",
      key: `kill:${command.trim()}`,
      hard: true,
      instead: KILL_INSTEAD,
    });
  }
  if (DRIVE_SEARCH.some((re) => re.test(command))) {
    out.push({
      kind: "command",
      what: "search every file on the whole drive — that can run for half an hour and hold the session up the whole time",
      key: `drive-search:${command.trim()}`,
      hard: true,
      instead: DRIVE_SEARCH_INSTEAD,
    });
  }
  return out;
}

const OUTWARD_RULES: { re: RegExp; what: string }[] = [
  { re: /(^|[\s;&|(])git(\s+-\S+(\s+\S+)?)*\s+push\b/i, what: "push to another repository (git push)" },
  { re: /\b(npm|pnpm|yarn|bun)(\.cmd)?\s+publish\b|\bcargo\s+publish\b|\btwine\s+upload\b|\bgem\s+push\b|\bdotnet\s+nuget\s+push\b/i, what: "publish a package" },
  { re: /\bdocker\s+push\b/i, what: "push an image to a registry (docker push)" },
  { re: /\bgh\s+(pr|issue|release|repo|gist)\s+(create|edit|delete|merge|close|comment|upload)\b/i, what: "change something on GitHub (gh)" },
];

/**
 * Worker tasks only: a command that sends the work somewhere else. A task works in its own
 * worktree and the owner decides what to keep; pushing or publishing skips that.
 */
export function outwardCommand(command: string): Finding[] {
  return OUTWARD_RULES.filter((r) => r.re.test(command)).map((r) => ({ kind: "command" as const, what: r.what, key: `out:${command.trim()}`, hard: true }));
}

const SINK = /^(\/dev\/(null|stdout|stderr|tty)|nul:?|\$null)$/i;
/** Every path it names is changed: created, written, moved away or deleted. */
const WRITES_ALL = /^(touch|mkdir|md|tee|Tee-Object|New-Item|ni|Set-Content|sc|Add-Content|ac|Out-File|mv|move|Move-Item|mi|ren|rename|Rename-Item|rni|rm|Remove-Item|ri|rd|rmdir|del|erase|unlink|truncate)$/i;
/** Only the last path (or -Destination / -t) is written; the others are only read. */
const WRITES_LAST = /^(cp|copy|Copy-Item|cpi|ln|New-Symlink|install)$/i;
/** Source then destination. */
const WRITES_SECOND = /^(xcopy|robocopy)$/i;
/** Options whose value is not a path. */
const VALUE_OPTS = /^-(Value|Encoding|InputObject|ItemType|Type|Filter|Include|Exclude|Force|Stream|Width|m|mode|Delimiter|NewName)$/i;
const DEST_OPTS = /^(-Destination|-t|--target-directory)$/i;

function writeTargets(cmd: string, args: string[]): string[] {
  const pos: string[] = [];
  let dest: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const eq = a.match(/^--target-directory=(.+)$/);
    if (eq) { dest = eq[1]!; continue; }
    if (DEST_OPTS.test(a)) { dest = args[++i] ?? null; continue; }
    if (VALUE_OPTS.test(a)) { if (!/^-Force$/i.test(a)) i++; continue; }
    if (/^-(Path|LiteralPath|FilePath)$/i.test(a)) continue;
    if (/^-/.test(a) || /^\/[A-Za-z]+(:\S*)?$/.test(a)) continue; // -flags, /S /E /MIR (cmd style)
    pos.push(a);
  }
  if (WRITES_ALL.test(cmd)) return pos;
  if (WRITES_LAST.test(cmd)) return dest ? [dest] : pos.length > 1 ? [pos[pos.length - 1]!] : [];
  if (WRITES_SECOND.test(cmd)) return pos[1] ? [pos[1]] : [];
  return [];
}

/** `> f`, `>> f`, `2> f`, `x>f`; not `2>&1`, `=>`, `->` or anything inside quotes. */
function redirectTargets(seg: string): string[] {
  const raw = seg.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const tok = raw[i]!;
    if (/^["']/.test(tok)) continue;
    const m = tok.match(/(^|[^=\-<>])[0-9&*]?>{1,2}(?!&)(.*)$/);
    if (!m) continue;
    const rest = m[2] ?? "";
    const target = rest ? rest : raw[i + 1] ? raw[++i]! : "";
    if (target) out.push(strip(target));
  }
  return out;
}

/**
 * Worker tasks only: a shell command that writes, copies, moves or deletes outside the task
 * folder (the temp folder is fine). It reads the usual forms — redirects, cp/mv/tee/touch/mkdir/rm
 * and their PowerShell names — not what a script does inside `node -e` or `python -c`.
 */
export function shellWrites(command: string, where: Where): Finding[] {
  const out: Finding[] = [];
  const cwd = path.resolve(where.cwd);
  const tmp = path.resolve(where.tmp ?? os.tmpdir());
  const seen = new Set<string>(deleteFindings(command, where).map((f) => f.key.replace(/^rm:/, "")));
  let base = cwd;
  const check = (t: string) => {
    if (SINK.test(t)) return;
    const expanded = expand(t, where);
    if (expanded === null) {
      const key = `write-var:${t}`;
      if (!seen.has(key)) { seen.add(key); out.push({ kind: "outside", what: `change a path named by a variable (${t})`, key }); }
      return;
    }
    const foreignDrive = process.platform !== "win32" && /^[A-Za-z]:([\\/]|$)/.test(expanded);
    const abs = foreignDrive ? expanded : path.resolve(base, expanded);
    if (!foreignDrive && (inside(abs, cwd) || inside(abs, tmp))) return;
    if (seen.has(abs) || seen.has(t)) return;
    seen.add(abs);
    out.push({ kind: "outside", what: `change files outside the task folder (${abs})`, key: `outside:${abs}` });
  };
  for (const seg of segments(command)) {
    for (const t of redirectTargets(seg)) check(t);
    let w = words(seg.replace(/(^|\s)[0-9&*]?>{1,2}(?!&)\s*("[^"]*"|'[^']*'|\S+)/g, " "));
    if (w[0] && /^(sudo|doas)$/i.test(w[0])) w = w.slice(1);
    const [cmd, ...args] = w;
    if (!cmd) continue;
    if (CD.test(cmd) && args[0]) {
      const to = expand(args[0], where);
      if (to) base = path.resolve(base, to);
      continue;
    }
    for (const t of writeTargets(cmd, args)) check(t);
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

// ---------- strict mode ----------

/** Programs that only look: listing, reading, searching, printing versions. */
const READ_ONLY = new Set([
  "ls", "dir", "cat", "type", "head", "tail", "less", "more", "wc", "grep", "egrep", "fgrep", "rg", "ag", "tree", "pwd",
  "echo", "printf", "which", "where", "whoami", "hostname", "date", "stat", "file", "du", "df", "uname", "id",
  "sort", "uniq", "cut", "tr", "diff", "cmp", "jq", "realpath", "dirname", "basename", "test", "[", "true", "false",
  "cd", "chdir", "pushd", "popd", "sl", "set-location", "push-location", "pop-location",
  "test-path", "select-string", "resolve-path", "measure-object", "select-object", "where-object", "sort-object",
  "format-table", "format-list", "out-string", "out-null", "write-output", "write-host", "join-path", "split-path",
  "gci", "gc", "gi", "gl", "pwd", "sls",
]);

/** Git subcommands that change nothing. */
const GIT_READ = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files", "blame", "describe", "shortlog", "reflog", "grep", "remote", "config", "branch", "tag", "stash"]);
/** ... as long as they come without the arguments that make them write. */
const GIT_WRITE_ARGS: Record<string, RegExp> = {
  remote: /^(add|remove|rm|rename|set-url|prune)$/,
  config: /^(--add|--unset|--unset-all|--replace-all|--edit|-e)$|^[^-]\S*$/, // `git config key value` writes; `--get`/`--list` read
  branch: /^(-d|-D|--delete|-m|-M|--move|-c|-C|--copy|--set-upstream-to|-u)$|^[^-]/,
  tag: /^(-d|--delete|-a|-s|-f)$|^[^-]/,
  stash: /^(push|pop|apply|drop|clear|save|store|create)$/,
};
/** npm, pnpm, yarn subcommands that change nothing. */
const PKG_READ = new Set(["ls", "list", "view", "info", "show", "outdated", "why", "explain", "help", "config", "root", "bin", "prefix", "search", "audit"]);
/** Tools whose first argument is a subcommand: "git commit" and "git push" are different kinds of command. */
const SUBCOMMAND_TOOLS = new Set(["git", "npm", "pnpm", "yarn", "bun", "npx", "bunx", "pnpx", "docker", "cargo", "go", "pip", "pip3", "uv", "dotnet", "kubectl", "gh", "brew", "apt", "winget", "choco", "scoop", "make", "deno", "poetry", "rustup", "conda", "mvn", "gradle", "composer"]);
/** ... and those whose subcommand takes a name: `npm run build` and `npm run dev` differ. */
const NAMED_SUB = /^(run|run-script|exec|x|dlx|test|-m)$/;

function programName(word: string): string {
  return path.basename(word.replace(/\\/g, "/")).replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase();
}

/** A segment's words with leading `VAR=value` assignments dropped. */
function commandWords(seg: string): string[] {
  const w = words(seg);
  while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]!)) w.shift();
  return w;
}

/** Writing a file through `>`/`>>` (not to /dev/null, $null or nul). */
function writesFile(seg: string): boolean {
  const re = /(^|[^0-9&<>])>>?\s*("[^"]*"|'[^']*'|[^\s;&|]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(seg))) {
    const to = strip(m[2]!).toLowerCase();
    if (to.startsWith("&")) continue;
    if (!["/dev/null", "$null", "nul", "nul:"].includes(to)) return true;
  }
  return false;
}

/** True when a command segment only looks and changes nothing. */
export function readOnlySegment(seg: string): boolean {
  if (writesFile(seg)) return false;
  const w = commandWords(seg);
  if (w.length === 0) return true;
  const prog = programName(w[0]!);
  const args = w.slice(1);
  if (args.length && args.every((a) => /^(--version|-v|-V|--help|-h|version|help)$/.test(a))) return true;
  if (prog === "find") return !args.some((a) => /^-(delete|exec|execdir|ok|fprint\w*)$/.test(a));
  if (prog === "sed") return !args.some((a) => /^(-i|--in-place)/.test(a));
  if (prog === "awk") return !args.some((a) => /inplace/.test(a));
  if (/^get-/.test(prog)) return true;
  if (prog === "git") {
    const sub = args.find((a) => !a.startsWith("-"));
    if (!sub || !GIT_READ.has(sub)) return false;
    const rest = args.slice(args.indexOf(sub) + 1);
    const writeArg = GIT_WRITE_ARGS[sub];
    if (sub === "config") return rest.some((a) => /^(--get\w*|--list|-l)$/.test(a));
    if (sub === "stash") return rest[0] === "list" || rest[0] === "show";
    return !writeArg || !rest.some((a) => writeArg.test(a));
  }
  if (prog === "npm" || prog === "pnpm" || prog === "yarn") {
    const sub = args.find((a) => !a.startsWith("-"));
    if (sub === "config") return args.includes("get") || args.includes("list");
    return Boolean(sub && PKG_READ.has(sub));
  }
  return READ_ONLY.has(prog);
}

/** The kind of command "Allow for this session" remembers: `npm test`, `git commit`, `node`. */
export function commandFamily(seg: string): string {
  const w = commandWords(seg);
  if (w.length === 0) return "";
  const prog = programName(w[0]!);
  if (!SUBCOMMAND_TOOLS.has(prog) && prog !== "python" && prog !== "python3" && prog !== "py") return prog;
  const rest = w.slice(1);
  // Options that take a value before the subcommand: `git -C dir push` is a push.
  for (let j = 0; j < rest.length - 1; j++) {
    if (/^(-C|-c|--git-dir|--work-tree|--prefix|--cwd|--dir|--manifest-path|-f|--file)$/.test(rest[j]!)) rest.splice(j, 2), j--;
    else if (!rest[j]!.startsWith("-")) break;
  }
  const i = rest.findIndex((a) => !a.startsWith("-") || NAMED_SUB.test(a));
  if (i < 0) return prog;
  const sub = rest[i]!;
  if (prog.startsWith("py")) return sub === "-m" && rest[i + 1] ? `${prog} -m ${rest[i + 1]}` : prog;
  if (NAMED_SUB.test(sub) && rest[i + 1] && !rest[i + 1]!.startsWith("-")) return `${prog} ${sub} ${rest[i + 1]}`;
  return `${prog} ${sub}`;
}

/** Strict mode: every part of a shell command that can change something, one finding per kind of command. */
export function strictFindings(command: string): Finding[] {
  const out: Finding[] = [];
  const seen = new Set<string>();
  for (const seg of segments(command)) {
    if (readOnlySegment(seg)) continue;
    const family = commandFamily(seg) || seg.slice(0, 40);
    if (seen.has(family)) continue;
    seen.add(family);
    out.push({ kind: "strict", what: `run \`${family}\``, key: `strict:${family}` });
  }
  return out;
}
