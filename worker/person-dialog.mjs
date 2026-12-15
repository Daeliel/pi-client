// A dialog on this computer, for the person: what the guard asks ("may I run this?") must reach
// a person, never the agent that gave Pi the task. The agent talks to the worker over MCP and
// has no way to answer a window on the desktop.
//
// Text goes to the dialog program as data (environment, argument list), never as code, so
// a command quoted in a question cannot run.

import { spawn } from "node:child_process";

/**
 * @typedef {{ method: "select" | "confirm" | "input" | "editor", title: string, message?: string,
 *   options?: string[], about?: string, timeoutMs?: number, signal?: AbortSignal }} PersonQuestion
 * @typedef {{ value?: string, confirmed?: boolean, cancelled?: boolean, unavailable?: string }} PersonAnswer
 */

const WINDOWS_SCRIPT = String.raw`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$kind = $env:PIW_KIND
$opts = @($env:PIW_OPTIONS -split "\n" | Where-Object { $_ -ne "" })
$form = New-Object System.Windows.Forms.Form
$form.Text = "Pi asks: " + $env:PIW_TITLE
$form.TopMost = $true
$form.StartPosition = "CenterScreen"
$form.Width = 640; $form.Height = 420
$form.Font = New-Object System.Drawing.Font("Segoe UI", 10)
$text = New-Object System.Windows.Forms.TextBox
$text.Multiline = $true; $text.ReadOnly = $true; $text.ScrollBars = "Vertical"
$text.Dock = "Fill"; $text.Text = $env:PIW_MESSAGE -replace "\r?\n", [Environment]::NewLine
$panel = New-Object System.Windows.Forms.FlowLayoutPanel
$panel.Dock = "Bottom"; $panel.AutoSize = $true; $panel.FlowDirection = "RightToLeft"; $panel.Padding = 8
$script:answer = $null
$entry = $null
if ($kind -eq "input" -or $kind -eq "editor") {
  $entry = New-Object System.Windows.Forms.TextBox
  $entry.Dock = "Bottom"; $entry.Multiline = ($kind -eq "editor"); if ($kind -eq "editor") { $entry.Height = 120 }
  $opts = @("OK")
}
if ($kind -eq "confirm") { $opts = @("Yes", "No") }
$rev = @($opts); [array]::Reverse($rev)
foreach ($o in $rev) {
  $b = New-Object System.Windows.Forms.Button
  $b.Text = $o; $b.AutoSize = $true; $b.Tag = $o; $b.TabStop = $false
  $b.Add_Click({ param($s, $e) $script:answer = $s.Tag; $form.Close() })
  $panel.Controls.Add($b)
}
$form.Controls.Add($text)
if ($entry) { $form.Controls.Add($entry) }
$form.Controls.Add($panel)
# Buttons answer to a click only: a person typing elsewhere when the window pops up must not
# answer it with Enter, Space or Tab. Typing goes to the read-only text (or the answer box).
$form.ActiveControl = $(if ($entry) { $entry } else { $text })
$form.Add_Shown({ $text.SelectionLength = 0 })
[void]$form.ShowDialog()
if ($null -eq $script:answer) { exit 2 }
if ($entry) { [Console]::Out.Write($entry.Text) } else { [Console]::Out.Write($script:answer) }
`;

const MAC_SCRIPT = `on run argv
  set k to item 1 of argv
  set t to item 2 of argv
  set m to item 3 of argv
  if k is "select" then
    set opts to items 4 thru -1 of argv
    set r to choose from list opts with title ("Pi asks: " & t) with prompt m
    if r is false then error number -128
    return item 1 of r
  else if k is "confirm" then
    set r to display dialog m with title ("Pi asks: " & t) buttons {"No", "Yes"} default button "No"
    return button returned of r
  else
    set r to display dialog m with title ("Pi asks: " & t) default answer ""
    return text returned of r
  end if
end run`;

function run(cmd, args, env, timeoutMs, signal) {
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      child = spawn(cmd, args, { env: { ...process.env, ...env }, windowsHide: false, stdio: ["ignore", "pipe", "ignore"] });
    } catch (e) {
      resolve({ code: null, out: "", missing: true });
      return;
    }
    const timer = timeoutMs ? setTimeout(() => child.kill(), timeoutMs) : undefined;
    // The question no longer matters (task stopped, server closing): take the window down.
    const close = () => child.kill();
    if (signal?.aborted) close();
    signal?.addEventListener("abort", close, { once: true });
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.on("error", (e) => {
      if (timer) clearTimeout(timer);
      resolve({ code: null, out: "", missing: e.code === "ENOENT" });
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

/** @param {PersonQuestion} q @returns {Promise<PersonAnswer>} */
export async function askPerson(q) {
  const message = [q.about, q.message].filter(Boolean).join("\n\n") || q.title;
  const options = q.method === "select" ? (q.options ?? []) : [];
  let r;
  if (process.platform === "win32") {
    const encoded = Buffer.from(WINDOWS_SCRIPT, "utf16le").toString("base64");
    r = await run(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      { PIW_KIND: q.method, PIW_TITLE: q.title, PIW_MESSAGE: message, PIW_OPTIONS: options.map((o) => o.replace(/[\r\n]+/g, " ")).join("\n") },
      q.timeoutMs,
      q.signal,
    );
  } else if (process.platform === "darwin") {
    r = await run("osascript", ["-e", MAC_SCRIPT, q.method, q.title, message, ...options], {}, q.timeoutMs, q.signal);
  } else {
    const title = `Pi asks: ${q.title}`;
    const args =
      q.method === "select" ? ["--list", "--title", title, "--text", message, "--column", "Choice", ...options]
      : q.method === "confirm" ? ["--question", "--default-cancel", "--title", title, "--text", message]
      : ["--entry", "--title", title, "--text", message];
    r = await run("zenity", args, {}, q.timeoutMs, q.signal);
    if (q.method === "confirm" && !r.missing) return { confirmed: r.code === 0 };
  }
  if (r.missing) return { cancelled: true, unavailable: "no dialog program on this computer (PowerShell, osascript or zenity)" };
  if (r.code !== 0) return { cancelled: true };
  const value = r.out.replace(/\r?\n$/, "");
  if (q.method === "confirm") return { confirmed: value === "Yes" };
  // A choice confirmed with nothing picked (Enter in a list) is no answer.
  if (q.method === "select" && !options.includes(value)) return { cancelled: true };
  return { value };
}
