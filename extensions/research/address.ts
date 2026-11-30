import * as net from "node:net";

/**
 * Which addresses the research tools (fetch_web_page and the research browser) may open.
 * One check for both, so a page the model reads cannot send either tool to this machine,
 * the local network or a cloud metadata service.
 */

const PRIVATE_V4 = [/^127\./, /^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^169\.254\./, /^0\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];

/** A URL the browser may open: http(s) on a public host. */
export function publicWebUrl(raw: string, allowPrivate = false): { ok: true; url: string } | { ok: false; reason: string } {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { ok: false, reason: "not a valid URL" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, reason: `${u.protocol} links are not opened` };
  if (allowPrivate) return { ok: true, url: u.href };
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const local =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".lan") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    !host.includes(".") && !host.includes(":") ||
    (net.isIPv4(host) && PRIVATE_V4.some((r) => r.test(host))) ||
    (net.isIPv6(host) && (host === "::1" || host === "::" || /^f[cd]/.test(host) || /^fe80/.test(host) || /^::ffff:/.test(host)));
  if (local) {
    return {
      ok: false,
      reason:
        "this machine and the local network are not opened — a safety rule the user controls. Do not look for a way around it (no source reading, no other tools). " +
        "For your own app use browser_* instead. If the user wants this address opened, tell them: add \"browseAllowPrivateHosts\": true to ~/.pi/research.config.json",
    };
  }
  return { ok: true, url: u.href };
}

/** Why a URL may not be fetched, or null when it may. */
export function blockedUrlReason(raw: string, allowPrivate = false): string | null {
  const check = publicWebUrl(raw, allowPrivate);
  return check.ok ? null : check.reason;
}
