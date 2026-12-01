import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CONFIG_DIR_NAME } from "../shared/config-paths";

/**
 * Clicking a Pi notification on Windows brings Pi's window forward.
 *
 * Windows PowerShell cannot listen for a toast's click, so the toast carries a link instead,
 * `pi-focus:<window handle>`, and a per-user link handler (HKCU\Software\Classes\pi-focus,
 * no admin) runs a tiny program with it. It has to be a real program: Windows will not start
 * PowerShell (or cmd) from a notification click. The program is built on the first
 * notification from the C# below, with the .NET compiler every Windows PC has, into
 * ~/.pi/notify-focus-v<n>.exe.
 *
 * For about a second after the click the notification popup itself holds the focus, and
 * Windows refuses to hand it over (Pi's taskbar button flashes instead). So the program keeps
 * asking for up to three seconds. It only ever brings a window to the front: a pi-focus: link
 * from anywhere else can do no more than that.
 *
 * Remove with: reg delete HKCU\Software\Classes\pi-focus /f (and the notify-focus files in ~/.pi).
 */

export const PROTOCOL = "pi-focus";
/** Raise when FOCUS_SOURCE changes: a new file name makes every PC build the new program. */
export const FOCUS_VERSION = 1;

export const FOCUS_SOURCE = `// Written by pi-client (notify): brings Pi's window forward when you click a Pi notification.
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;

static class PiNotifyFocus {
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);

  static void Log(string link, string what) {
    try {
      string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".pi");
      File.WriteAllText(Path.Combine(dir, "notify-focus.log"), DateTime.Now.ToString("s") + " " + link + " " + what + Environment.NewLine);
    } catch { }
  }

  static void Main(string[] args) {
    string link = args.Length > 0 ? args[0] : "";
    // pi-focus:12345 (Windows may add a trailing slash). Digits only: nothing else is acted on.
    Match m = Regex.Match(link, @"^pi-focus:/*(\\d{1,20})/?$");
    if (!m.Success) { Log(link, "ignored: not a window number"); return; }
    IntPtr h = new IntPtr(long.Parse(m.Groups[1].Value));
    if (!IsWindow(h)) { Log(link, "that window is gone"); return; }
    if (IsIconic(h)) ShowWindow(h, 9); // SW_RESTORE
    // Above everything for an instant: in sight even while Windows holds the focus back.
    SetWindowPos(h, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);
    SetWindowPos(h, new IntPtr(-2), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);
    // The notification popup keeps the focus for about a second after the click: keep asking.
    DateTime start = DateTime.Now;
    while ((DateTime.Now - start).TotalSeconds < 3) {
      SetForegroundWindow(h);
      Thread.Sleep(250);
      if (GetForegroundWindow() == h) {
        Log(link, "in front after " + (int)(DateTime.Now - start).TotalMilliseconds + " ms");
        return;
      }
    }
    Log(link, "Windows kept another window in front");
  }
}
`;

export interface FocusFiles {
  /** The C# the program is built from. */
  source: string;
  /** The program the link handler runs (built by the notification script when missing). */
  exe: string;
}

export function focusFiles(home: string = os.homedir()): FocusFiles {
  const dir = path.join(home, CONFIG_DIR_NAME);
  return { source: path.join(dir, `notify-focus-v${FOCUS_VERSION}.cs`), exe: path.join(dir, `notify-focus-v${FOCUS_VERSION}.exe`) };
}

/** Write the handler's source when missing or out of date (and drop older versions). Null when it cannot be written. */
export function ensureFocusSource(home: string = os.homedir()): FocusFiles | null {
  const files = focusFiles(home);
  try {
    if (!(fs.existsSync(files.source) && fs.readFileSync(files.source, "utf8") === FOCUS_SOURCE)) {
      fs.mkdirSync(path.dirname(files.source), { recursive: true });
      fs.writeFileSync(files.source, FOCUS_SOURCE, "utf8");
      // A changed source must be built again.
      fs.rmSync(files.exe, { force: true });
    }
    // Earlier handlers: a PowerShell script Windows would not run, and older program versions.
    const dir = path.dirname(files.source);
    for (const f of fs.readdirSync(dir)) {
      if (f === "notify-focus.ps1" || (/^notify-focus-v\d+\.(cs|exe)$/.test(f) && !f.startsWith(`notify-focus-v${FOCUS_VERSION}.`))) {
        fs.rmSync(path.join(dir, f), { force: true });
      }
    }
    return files;
  } catch {
    return null;
  }
}

/** The command Windows runs for a pi-focus: link. */
export function handlerCommand(exe: string): string {
  return `"${exe}" "%1"`;
}
